use crate::history::{HistoryAction, NoteSnapshot, WindowSyncAction};
use crate::models::{
    AppDataPayload, AppPreferences, BackupSnapshot, CompletionRecord, CreateNoteInput,
    CreateTaskInput, HistoryStatus, StickyNote, TaskItem, UndoRedoResult, UpdateNoteInput,
    UpdateTaskInput,
};
use crate::recurrence::period_key_for_date;
use chrono::{Duration, Local, Utc};
use rusqlite::{params, Connection, OptionalExtension, Result, Transaction};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

const INIT_SQL: &str = include_str!("../migrations/001_init.sql");
const MAX_HISTORY_ENTRIES: i64 = 100;

fn normalize_checklist_recurrence(rec: Option<String>) -> Option<String> {
    match rec.as_deref().map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("daily") => Some("daily".to_string()),
        Some("weekly") => Some("weekly".to_string()),
        Some("monthly") => Some("monthly".to_string()),
        _ => None,
    }
}

fn push_history_on_conn(conn: &Connection, label: &str, action: &HistoryAction) -> Result<()> {
    let action_json = serde_json::to_string(action)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    let now = Utc::now().to_rfc3339();

    // Any new operation clears the Redo stack.
    conn.execute("DELETE FROM undo_history WHERE stack = 'redo'", [])?;
    conn.execute(
        "INSERT INTO undo_history (stack, label, action_json, created_at)
         VALUES ('undo', ?1, ?2, ?3)",
        params![label, action_json, now],
    )?;

    // Keep history bounded to MAX_HISTORY_ENTRIES.
    conn.execute(
        "DELETE FROM undo_history
         WHERE stack = 'undo'
           AND id NOT IN (
               SELECT id FROM undo_history
               WHERE stack = 'undo'
               ORDER BY id DESC
               LIMIT ?1
           )",
        params![MAX_HISTORY_ENTRIES],
    )?;
    Ok(())
}

fn describe_note_update(before: &StickyNote, after: &StickyNote) -> &'static str {
    if before.archived != after.archived {
        return if after.archived {
            "Archive note"
        } else {
            "Restore note"
        };
    }

    let mut changed_fields = 0usize;
    let title_changed = before.title != after.title;
    let content_changed = before.content != after.content;
    let color_changed = before.color != after.color;
    let pinned_changed = before.pinned != after.pinned;
    let recurrence_changed = before.recurrence != after.recurrence;
    let opacity_changed = (before.opacity - after.opacity).abs() > 0.0001;

    for flag in [
        title_changed,
        content_changed,
        color_changed,
        pinned_changed,
        recurrence_changed,
        opacity_changed,
    ] {
        if flag {
            changed_fields += 1;
        }
    }

    if changed_fields == 1 {
        if content_changed {
            return "Edit note text";
        }
        if title_changed {
            return "Rename note";
        }
        if color_changed {
            return "Change note color";
        }
        if pinned_changed {
            return if after.pinned {
                "Pin note"
            } else {
                "Unpin note"
            };
        }
        if recurrence_changed {
            return "Change checklist schedule";
        }
        if opacity_changed {
            return "Change note opacity";
        }
    }

    "Update note"
}

pub struct Database {
    conn: Connection,
    path: PathBuf,
}

impl Database {
    pub fn open_default() -> Result<Self> {
        let mut dir: PathBuf = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
        dir.push("smart-sticky-notes");
        let _ = fs::create_dir_all(&dir);
        let db_path = dir.join("notes.db");
        let conn = Connection::open(&db_path)?;
        conn.execute_batch(INIT_SQL)?;
        let mut db = Self {
            conn,
            path: db_path,
        };
        db.run_migrations()?;
        db.seed_if_empty()?;
        Ok(db)
    }

    /// Safely migrates existing user SQLite databases in-place without disturbing existing notes,
    /// tasks, recurring completion records, or preferences.
    fn run_migrations(&self) -> Result<()> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(tasks)")?;
        let columns = stmt
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>>>()?;
        drop(stmt);

        if !columns.iter().any(|c| c == "completed") {
            self.conn.execute(
                "ALTER TABLE tasks ADD COLUMN completed INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }

        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS undo_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                stack TEXT NOT NULL CHECK (stack IN ('undo', 'redo')),
                label TEXT NOT NULL,
                action_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_undo_history_stack_id
                ON undo_history(stack, id DESC);",
        )?;

        Ok(())
    }

    pub fn db_path_string(&self) -> String {
        self.path.to_string_lossy().to_string()
    }

    fn seed_if_empty(&mut self) -> Result<()> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
        if count > 0 {
            return Ok(());
        }

        let now_iso = Utc::now().to_rfc3339();
        let today = Local::now().date_naive();
        let reset_day = 1u32;

        let tx = self.conn.transaction()?;

        // Starter Daily Checklist
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, 'checklist', '', 'daily', 'butter', 1, 0, 80, 90, 320, 390, 0, 0, 1, 0.97, ?3, ?3)",
            params!["note-daily-1", "Daily Essentials", now_iso],
        )?;

        let daily_tasks = [
            ("task-d1", "Review today's top 3 priorities", "Before opening email or chat", 0),
            ("task-d2", "90-minute deep focus block", "Close distractions and focus on key task", 1),
            ("task-d3", "Clear inbox & code reviews", "", 2),
            ("task-d4", "Walk or stretch break", "Step away from the screen mid-afternoon", 3),
            ("task-d5", "End-of-day desk & git commit", "", 4),
        ];
        for (id, title, details, pos) in daily_tasks {
            tx.execute(
                "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
                 VALUES (?1, 'note-daily-1', ?2, ?3, ?4, 0, ?5)",
                params![id, title, details, pos, now_iso],
            )?;
        }

        // Starter Weekly Checklist
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, 'checklist', '', 'weekly', 'sage', 1, 0, 425, 90, 320, 360, 0, 0, 0, 0.97, ?3, ?3)",
            params!["note-weekly-1", "Weekly Maintenance", now_iso],
        )?;

        let weekly_tasks = [
            ("task-w1", "Run Linux system updates", "Check kernel and packages", 0),
            ("task-w2", "Review upcoming week calendar", "", 1),
            ("task-w3", "Clean Downloads & temp builds", "", 2),
            ("task-w4", "Verify dotfiles & notes backup", "", 3),
        ];
        for (id, title, details, pos) in weekly_tasks {
            tx.execute(
                "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
                 VALUES (?1, 'note-weekly-1', ?2, ?3, ?4, 0, ?5)",
                params![id, title, details, pos, now_iso],
            )?;
        }

        // Starter Monthly Checklist (hidden initially so desktop stays tidy, easy to open)
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, 'checklist', '', 'monthly', 'sky', 0, 0, 770, 90, 320, 350, 0, 1, 0, 0.97, ?3, ?3)",
            params!["note-monthly-1", "Monthly Reset", now_iso],
        )?;

        let monthly_tasks = [
            ("task-m1", "Review monthly budget & subscriptions", "", 0),
            ("task-m2", "Verify offsite SSD backups", "", 1),
            ("task-m3", "Audit SSH keys & password manager", "", 2),
        ];
        for (id, title, details, pos) in monthly_tasks {
            tx.execute(
                "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
                 VALUES (?1, 'note-monthly-1', ?2, ?3, ?4, 0, ?5)",
                params![id, title, details, pos, now_iso],
            )?;
        }

        // Starter Plain Sticky Note
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, 'text', ?3, NULL, 'paper', 0, 0, 80, 505, 320, 220, 0, 0, 0, 0.97, ?4, ?4)",
            params![
                "note-text-1",
                "Scratchpad",
                "Quick Linux notes:\n- Drag any sticky note by its top bar\n- Pin notes to stay Always on Top\n- Press Ctrl+Alt+N anywhere to create a note",
                now_iso
            ],
        )?;

        // Historical completions for today and yesterday so History has immediate data
        let today_daily = period_key_for_date("daily", today, reset_day);
        let yest_daily = period_key_for_date("daily", today - Duration::days(1), reset_day);
        let this_week = period_key_for_date("weekly", today, reset_day);
        let last_week = period_key_for_date("weekly", today - Duration::days(7), reset_day);

        for (tid, title) in [
            ("task-d1", "Review today's top 3 priorities"),
            ("task-d2", "90-minute deep focus block"),
        ] {
            tx.execute(
                "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
                 VALUES (?1, ?2, 'note-daily-1', 'daily', ?3, ?4, ?5)",
                params![format!("cmp-{}-{}", tid, today_daily), tid, today_daily, title, now_iso],
            )?;
        }

        for (tid, title, _, _) in daily_tasks {
            tx.execute(
                "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
                 VALUES (?1, ?2, 'note-daily-1', 'daily', ?3, ?4, ?5)",
                params![format!("cmp-{}-{}", tid, yest_daily), tid, yest_daily, title, now_iso],
            )?;
        }

        tx.execute(
            "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
             VALUES (?1, 'task-w1', 'note-weekly-1', 'weekly', ?2, 'Run Linux system updates', ?3)",
            params![format!("cmp-w1-{}", this_week), this_week, now_iso],
        )?;

        for (tid, title, _, _) in weekly_tasks {
            tx.execute(
                "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
                 VALUES (?1, ?2, 'note-weekly-1', 'weekly', ?3, ?4, ?5)",
                params![format!("cmp-{}-{}", tid, last_week), tid, last_week, title, now_iso],
            )?;
        }

        let default_prefs =
            serde_json::to_string(&AppPreferences::default()).unwrap_or_else(|_| "{}".to_string());
        tx.execute(
            "INSERT OR REPLACE INTO preferences (key, value_json) VALUES ('app_preferences', ?1)",
            params![default_prefs],
        )?;

        tx.commit()?;
        Ok(())
    }

    fn map_note_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StickyNote> {
        Ok(StickyNote {
            id: row.get(0)?,
            title: row.get(1)?,
            kind: row.get(2)?,
            content: row.get(3)?,
            recurrence: row.get(4)?,
            color: row.get(5)?,
            pinned: row.get::<_, i32>(6)? != 0,
            archived: row.get::<_, i32>(7)? != 0,
            x: row.get(8)?,
            y: row.get(9)?,
            width: row.get(10)?,
            height: row.get(11)?,
            is_shaded: row.get::<_, i32>(12)? != 0,
            is_hidden: row.get::<_, i32>(13)? != 0,
            always_on_top: row.get::<_, i32>(14)? != 0,
            opacity: row.get(15)?,
            created_at: row.get(16)?,
            updated_at: row.get(17)?,
        })
    }

    fn map_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskItem> {
        Ok(TaskItem {
            id: row.get(0)?,
            note_id: row.get(1)?,
            title: row.get(2)?,
            details: row.get(3)?,
            position: row.get(4)?,
            completed: row.get::<_, i32>(5)? != 0,
            created_at: row.get(6)?,
        })
    }

    fn map_completion_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CompletionRecord> {
        Ok(CompletionRecord {
            id: row.get(0)?,
            task_id: row.get(1)?,
            note_id: row.get(2)?,
            recurrence: row.get(3)?,
            period_key: row.get(4)?,
            task_title_snapshot: row.get(5)?,
            completed_at: row.get(6)?,
        })
    }

    pub fn get_note(&self, note_id: &str) -> Result<Option<StickyNote>> {
        self.conn
            .query_row(
                "SELECT id, title, kind, content, recurrence, color, pinned, archived,
                        x, y, width, height, is_shaded, is_hidden, always_on_top, opacity,
                        created_at, updated_at
                 FROM notes WHERE id = ?1",
                params![note_id],
                Self::map_note_row,
            )
            .optional()
    }

    pub fn get_all_notes(&self) -> Result<Vec<StickyNote>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, title, kind, content, recurrence, color, pinned, archived,
                    x, y, width, height, is_shaded, is_hidden, always_on_top, opacity,
                    created_at, updated_at
             FROM notes ORDER BY pinned DESC, updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], Self::map_note_row)?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn get_task(&self, task_id: &str) -> Result<Option<TaskItem>> {
        self.conn
            .query_row(
                "SELECT id, note_id, title, details, position, completed, created_at
                 FROM tasks WHERE id = ?1",
                params![task_id],
                Self::map_task_row,
            )
            .optional()
    }

    fn get_tasks_for_note(&self, note_id: &str) -> Result<Vec<TaskItem>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, note_id, title, details, position, completed, created_at
             FROM tasks WHERE note_id = ?1 ORDER BY position ASC, created_at ASC",
        )?;
        let rows = stmt
            .query_map(params![note_id], Self::map_task_row)?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn get_completions_for_note(&self, note_id: &str) -> Result<Vec<CompletionRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
             FROM task_completions WHERE note_id = ?1 ORDER BY completed_at DESC",
        )?;
        let rows = stmt
            .query_map(params![note_id], Self::map_completion_row)?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn get_completions_for_task(&self, task_id: &str) -> Result<Vec<CompletionRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
             FROM task_completions WHERE task_id = ?1 ORDER BY completed_at DESC",
        )?;
        let rows = stmt
            .query_map(params![task_id], Self::map_completion_row)?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn capture_note_snapshot(&self, note_id: &str) -> Result<Option<NoteSnapshot>> {
        let Some(note) = self.get_note(note_id)? else {
            return Ok(None);
        };
        let tasks = self.get_tasks_for_note(note_id)?;
        let completions = self.get_completions_for_note(note_id)?;
        Ok(Some(NoteSnapshot {
            note,
            tasks,
            completions,
        }))
    }

    pub fn get_all_data(&self) -> Result<AppDataPayload> {
        let notes = self.get_all_notes()?;

        let mut task_stmt = self.conn.prepare(
            "SELECT id, note_id, title, details, position, completed, created_at
             FROM tasks ORDER BY position ASC, created_at ASC",
        )?;
        let tasks = task_stmt
            .query_map([], Self::map_task_row)?
            .collect::<Result<Vec<_>>>()?;

        let mut cmp_stmt = self.conn.prepare(
            "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
             FROM task_completions ORDER BY completed_at DESC",
        )?;
        let completions = cmp_stmt
            .query_map([], Self::map_completion_row)?
            .collect::<Result<Vec<_>>>()?;

        let preferences = self.get_preferences()?;

        Ok(AppDataPayload {
            notes,
            tasks,
            completions,
            preferences,
        })
    }

    pub fn get_preferences(&self) -> Result<AppPreferences> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM preferences WHERE key = 'app_preferences'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw
            .and_then(|s| serde_json::from_str::<AppPreferences>(&s).ok())
            .unwrap_or_default())
    }

    pub fn save_preferences(&self, prefs: &AppPreferences) -> Result<()> {
        let raw = serde_json::to_string(prefs).unwrap_or_else(|_| "{}".to_string());
        self.conn.execute(
            "INSERT OR REPLACE INTO preferences (key, value_json) VALUES ('app_preferences', ?1)",
            params![raw],
        )?;
        Ok(())
    }

    pub fn create_note(&mut self, input: CreateNoteInput) -> Result<StickyNote> {
        let prefs = self.get_preferences()?;
        let active_count: i32 = self.conn.query_row(
            "SELECT COUNT(*) FROM notes WHERE archived = 0",
            [],
            |row| row.get(0),
        )?;

        let id = format!("note-{}", Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let kind = if input.kind == "checklist" {
            "checklist"
        } else {
            "text"
        };
        let recurrence = if kind == "checklist" {
            normalize_checklist_recurrence(input.recurrence)
        } else {
            None
        };
        let color = input.color.unwrap_or_else(|| {
            if kind == "checklist" {
                "butter".to_string()
            } else {
                "paper".to_string()
            }
        });
        let offset = (active_count % 6) * 36;
        let x = 110 + offset;
        let y = 96 + offset;
        let width = 320;
        let height = if kind == "checklist" { 385 } else { 250 };
        let always_on_top = input.always_on_top.unwrap_or(prefs.default_always_on_top);
        let pinned = input.pinned.unwrap_or(false);
        let content = input.content.unwrap_or_default();
        let trimmed_title = input.title.trim().to_string();

        let created_note = StickyNote {
            id: id.clone(),
            title: trimmed_title,
            kind: kind.to_string(),
            content,
            recurrence: recurrence.clone(),
            color,
            pinned,
            archived: false,
            x,
            y,
            width,
            height,
            is_shaded: false,
            is_hidden: false,
            always_on_top,
            opacity: 0.97,
            created_at: now.clone(),
            updated_at: now.clone(),
        };

        let mut created_tasks: Vec<TaskItem> = Vec::new();
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11, 0, 0, ?12, 0.97, ?13, ?13)",
            params![
                created_note.id,
                created_note.title,
                created_note.kind,
                created_note.content,
                created_note.recurrence,
                created_note.color,
                created_note.pinned as i32,
                created_note.x,
                created_note.y,
                created_note.width,
                created_note.height,
                created_note.always_on_top as i32,
                created_note.created_at
            ],
        )?;

        if let Some(initial_tasks) = input.initial_tasks {
            let mut pos = 0i32;
            for task_title in initial_tasks {
                let trimmed = task_title.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let tid = format!("task-{}", Uuid::new_v4().simple());
                tx.execute(
                    "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
                     VALUES (?1, ?2, ?3, '', ?4, 0, ?5)",
                    params![tid, id, trimmed, pos, now],
                )?;
                created_tasks.push(TaskItem {
                    id: tid,
                    note_id: id.clone(),
                    title: trimmed.to_string(),
                    details: String::new(),
                    position: pos,
                    completed: false,
                    created_at: now.clone(),
                });
                pos += 1;
            }
        }

        let label = if created_note.kind == "checklist" {
            match created_note.recurrence.as_deref() {
                Some("daily") => "Create daily checklist",
                Some("weekly") => "Create weekly checklist",
                Some("monthly") => "Create monthly checklist",
                _ => "Create regular checklist",
            }
        } else {
            "Create note"
        };

        let snapshot = NoteSnapshot {
            note: created_note.clone(),
            tasks: created_tasks,
            completions: Vec::new(),
        };
        push_history_on_conn(&tx, label, &HistoryAction::CreateNote { snapshot })?;
        tx.commit()?;

        Ok(created_note)
    }

    pub fn update_note(&mut self, input: UpdateNoteInput) -> Result<Option<StickyNote>> {
        let Some(before) = self.get_note(&input.id)? else {
            return Ok(None);
        };
        let mut after = before.clone();

        if let Some(title) = input.title {
            after.title = title;
        }
        if let Some(content) = input.content {
            after.content = content;
        }
        if let Some(rec) = input.recurrence {
            if after.kind == "checklist" {
                after.recurrence = normalize_checklist_recurrence(Some(rec));
            }
        }
        if let Some(color) = input.color {
            after.color = color;
        }
        if let Some(pinned) = input.pinned {
            after.pinned = pinned;
        }
        if let Some(archived) = input.archived {
            after.archived = archived;
            if archived {
                after.is_hidden = true;
            } else if before.archived {
                after.is_hidden = false;
            }
        }
        if let Some(opacity) = input.opacity {
            after.opacity = opacity.clamp(0.70, 1.0);
        }

        let unchanged = before.title == after.title
            && before.content == after.content
            && before.recurrence == after.recurrence
            && before.color == after.color
            && before.pinned == after.pinned
            && before.archived == after.archived
            && (before.opacity - after.opacity).abs() <= 0.0001;

        if unchanged {
            return Ok(Some(before));
        }

        after.updated_at = Utc::now().to_rfc3339();
        let label = describe_note_update(&before, &after);

        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE notes
             SET title = ?2, content = ?3, recurrence = ?4, color = ?5,
                 pinned = ?6, archived = ?7, is_hidden = ?8, opacity = ?9, updated_at = ?10
             WHERE id = ?1",
            params![
                after.id,
                after.title,
                after.content,
                after.recurrence,
                after.color,
                after.pinned as i32,
                after.archived as i32,
                after.is_hidden as i32,
                after.opacity,
                after.updated_at
            ],
        )?;

        push_history_on_conn(
            &tx,
            label,
            &HistoryAction::UpdateNote {
                before,
                after: after.clone(),
            },
        )?;
        tx.commit()?;

        Ok(Some(after))
    }

    pub fn update_window_position(&self, note_id: &str, x: i32, y: i32) -> Result<()> {
        self.conn.execute(
            "UPDATE notes SET x = ?2, y = ?3 WHERE id = ?1",
            params![note_id, x, y],
        )?;
        Ok(())
    }

    pub fn update_window_size(&self, note_id: &str, width: i32, height: i32) -> Result<()> {
        self.conn.execute(
            "UPDATE notes SET width = ?2, height = ?3 WHERE id = ?1 AND is_shaded = 0",
            params![note_id, width.max(240), height.max(180)],
        )?;
        Ok(())
    }

    pub fn set_note_hidden(&self, note_id: &str, hidden: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE notes SET is_hidden = ?2 WHERE id = ?1",
            params![note_id, hidden as i32],
        )?;
        Ok(())
    }

    pub fn set_note_always_on_top(&self, note_id: &str, always_on_top: bool) -> Result<()> {
        let Some(before) = self.get_note(note_id)? else {
            return Ok(());
        };
        if before.always_on_top == always_on_top {
            return Ok(());
        }
        let mut after = before.clone();
        after.always_on_top = always_on_top;
        after.updated_at = Utc::now().to_rfc3339();

        self.conn.execute(
            "UPDATE notes SET always_on_top = ?2, updated_at = ?3 WHERE id = ?1",
            params![note_id, always_on_top as i32, after.updated_at],
        )?;

        let label = if always_on_top {
            "Pin note on top"
        } else {
            "Unpin note from top"
        };
        push_history_on_conn(&self.conn, label, &HistoryAction::UpdateNote { before, after })?;
        Ok(())
    }

    pub fn set_note_shaded(&self, note_id: &str, shaded: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE notes SET is_shaded = ?2 WHERE id = ?1",
            params![note_id, shaded as i32],
        )?;
        Ok(())
    }

    pub fn delete_note(&mut self, note_id: &str) -> Result<()> {
        let Some(snapshot) = self.capture_note_snapshot(note_id)? else {
            return Ok(());
        };
        let label = if snapshot.note.kind == "checklist" {
            "Delete checklist"
        } else {
            "Delete note"
        };

        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM notes WHERE id = ?1", params![note_id])?;
        push_history_on_conn(&tx, label, &HistoryAction::DeleteNote { snapshot })?;
        tx.commit()?;
        Ok(())
    }

    pub fn create_task(&mut self, input: CreateTaskInput) -> Result<TaskItem> {
        let id = format!("task-{}", Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let next_pos: i32 = self.conn.query_row(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM tasks WHERE note_id = ?1",
            params![input.note_id],
            |row| row.get(0),
        )?;
        let title = input.title.trim().to_string();
        let details = input.details.unwrap_or_default().trim().to_string();

        let task = TaskItem {
            id,
            note_id: input.note_id,
            title,
            details,
            position: next_pos,
            completed: false,
            created_at: now.clone(),
        };

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
            params![
                task.id,
                task.note_id,
                task.title,
                task.details,
                task.position,
                task.created_at
            ],
        )?;
        tx.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![task.note_id, now],
        )?;
        push_history_on_conn(
            &tx,
            "Add checklist item",
            &HistoryAction::CreateTask { task: task.clone() },
        )?;
        tx.commit()?;

        Ok(task)
    }

    pub fn update_task(&mut self, input: UpdateTaskInput) -> Result<()> {
        let Some(before) = self.get_task(&input.id)? else {
            return Ok(());
        };
        let next_title = input
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| before.title.clone());
        let next_details = input
            .details
            .map(|d| d.trim().to_string())
            .unwrap_or_else(|| before.details.clone());

        if next_title == before.title && next_details == before.details {
            return Ok(());
        }

        let mut after = before.clone();
        after.title = next_title;
        after.details = next_details;
        let now = Utc::now().to_rfc3339();

        let tx = self.conn.transaction()?;
        tx.execute(
            "UPDATE tasks SET title = ?2, details = ?3 WHERE id = ?1",
            params![after.id, after.title, after.details],
        )?;
        tx.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![after.note_id, now],
        )?;
        push_history_on_conn(
            &tx,
            "Edit checklist item",
            &HistoryAction::UpdateTask { before, after },
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_task(&mut self, task_id: &str) -> Result<()> {
        let Some(task) = self.get_task(task_id)? else {
            return Ok(());
        };
        let completions = self.get_completions_for_task(task_id)?;
        let now = Utc::now().to_rfc3339();

        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM tasks WHERE id = ?1", params![task_id])?;
        tx.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![task.note_id, now],
        )?;
        push_history_on_conn(
            &tx,
            "Delete checklist item",
            &HistoryAction::DeleteTask { task, completions },
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_tasks(&mut self, note_id: &str, ordered_ids: &[String]) -> Result<()> {
        let current_tasks = self.get_tasks_for_note(note_id)?;
        let before_order: Vec<(String, i32)> = current_tasks
            .iter()
            .map(|t| (t.id.clone(), t.position))
            .collect();
        let before_ids: Vec<&str> = current_tasks.iter().map(|t| t.id.as_str()).collect();
        let next_ids: Vec<&str> = ordered_ids.iter().map(|s| s.as_str()).collect();
        if before_ids == next_ids {
            return Ok(());
        }

        let after_order: Vec<(String, i32)> = ordered_ids
            .iter()
            .enumerate()
            .map(|(idx, tid)| (tid.clone(), idx as i32))
            .collect();
        let now = Utc::now().to_rfc3339();

        let tx = self.conn.transaction()?;
        for (idx, tid) in ordered_ids.iter().enumerate() {
            tx.execute(
                "UPDATE tasks SET position = ?1 WHERE id = ?2 AND note_id = ?3",
                params![idx as i32, tid, note_id],
            )?;
        }
        tx.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![note_id, now],
        )?;
        push_history_on_conn(
            &tx,
            "Reorder checklist items",
            &HistoryAction::ReorderTasks {
                note_id: note_id.to_string(),
                before_order,
                after_order,
            },
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Toggles task completion:
    /// - For Regular Checklists (`kind = 'checklist'`, `recurrence IS NULL`): persists directly
    ///   on `tasks.completed` (never resets automatically and never writes to `task_completions`).
    /// - For Recurring Checklists (`daily` | `weekly` | `monthly`): toggles strictly for the given
    ///   local `period_key` in `task_completions` without altering other periods.
    pub fn toggle_task_completion(
        &mut self,
        note_id: &str,
        task_id: &str,
        period_key: &str,
    ) -> Result<bool> {
        let Some(note) = self.get_note(note_id)? else {
            return Ok(false);
        };
        let Some(task) = self.get_task(task_id)? else {
            return Ok(false);
        };
        let now = Utc::now().to_rfc3339();

        // Non-recurring Regular Checklist
        if note.kind == "checklist" && note.recurrence.is_none() {
            let before_completed = task.completed;
            let after_completed = !before_completed;
            let label = if after_completed {
                "Check item"
            } else {
                "Uncheck item"
            };

            let tx = self.conn.transaction()?;
            tx.execute(
                "UPDATE tasks SET completed = ?2 WHERE id = ?1",
                params![task_id, after_completed as i32],
            )?;
            tx.execute(
                "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                params![note_id, now],
            )?;
            push_history_on_conn(
                &tx,
                label,
                &HistoryAction::ToggleRegularTask {
                    note_id: note_id.to_string(),
                    task_id: task_id.to_string(),
                    before_completed,
                    after_completed,
                },
            )?;
            tx.commit()?;
            return Ok(after_completed);
        }

        // Recurring Checklist (daily / weekly / monthly)
        let recurrence = note.recurrence.unwrap_or_else(|| "daily".to_string());
        let existing: Option<CompletionRecord> = self
            .conn
            .query_row(
                "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
                 FROM task_completions WHERE task_id = ?1 AND period_key = ?2",
                params![task_id, period_key],
                Self::map_completion_row,
            )
            .optional()?;

        let tx = self.conn.transaction()?;
        if let Some(record) = existing {
            tx.execute(
                "DELETE FROM task_completions WHERE id = ?1",
                params![record.id],
            )?;
            tx.execute(
                "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                params![note_id, now],
            )?;
            push_history_on_conn(
                &tx,
                "Uncheck item",
                &HistoryAction::ToggleRecurringTask {
                    note_id: note_id.to_string(),
                    task_id: task_id.to_string(),
                    period_key: period_key.to_string(),
                    before_record: Some(record),
                    after_record: None,
                },
            )?;
            tx.commit()?;
            return Ok(false);
        }

        let new_record = CompletionRecord {
            id: format!("cmp-{}", Uuid::new_v4().simple()),
            task_id: task_id.to_string(),
            note_id: note_id.to_string(),
            recurrence,
            period_key: period_key.to_string(),
            task_title_snapshot: task.title,
            completed_at: now.clone(),
        };

        tx.execute(
            "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                new_record.id,
                new_record.task_id,
                new_record.note_id,
                new_record.recurrence,
                new_record.period_key,
                new_record.task_title_snapshot,
                new_record.completed_at
            ],
        )?;
        tx.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![note_id, now],
        )?;
        push_history_on_conn(
            &tx,
            "Check item",
            &HistoryAction::ToggleRecurringTask {
                note_id: note_id.to_string(),
                task_id: task_id.to_string(),
                period_key: period_key.to_string(),
                before_record: None,
                after_record: Some(new_record),
            },
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn get_history_status(&self) -> Result<HistoryStatus> {
        let undo_count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM undo_history WHERE stack = 'undo'",
            [],
            |row| row.get(0),
        )?;
        let redo_count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM undo_history WHERE stack = 'redo'",
            [],
            |row| row.get(0),
        )?;
        let undo_label: Option<String> = self
            .conn
            .query_row(
                "SELECT label FROM undo_history WHERE stack = 'undo' ORDER BY id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let redo_label: Option<String> = self
            .conn
            .query_row(
                "SELECT label FROM undo_history WHERE stack = 'redo' ORDER BY id DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;

        Ok(HistoryStatus {
            can_undo: undo_count > 0,
            can_redo: redo_count > 0,
            undo_label,
            redo_label,
            undo_count: undo_count.max(0) as usize,
            redo_count: redo_count.max(0) as usize,
        })
    }

    fn insert_note_snapshot_in_tx(tx: &Transaction<'_>, snapshot: &NoteSnapshot) -> Result<()> {
        let note = &snapshot.note;
        tx.execute(
            "INSERT OR REPLACE INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                note.id,
                note.title,
                note.kind,
                note.content,
                note.recurrence,
                note.color,
                note.pinned as i32,
                note.archived as i32,
                note.x,
                note.y,
                note.width,
                note.height,
                note.is_shaded as i32,
                note.is_hidden as i32,
                note.always_on_top as i32,
                note.opacity,
                note.created_at,
                note.updated_at
            ],
        )?;

        for task in &snapshot.tasks {
            tx.execute(
                "INSERT OR REPLACE INTO tasks (id, note_id, title, details, position, completed, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    task.id,
                    task.note_id,
                    task.title,
                    task.details,
                    task.position,
                    task.completed as i32,
                    task.created_at
                ],
            )?;
        }

        for cmp in &snapshot.completions {
            tx.execute(
                "INSERT OR REPLACE INTO task_completions (
                    id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    cmp.id,
                    cmp.task_id,
                    cmp.note_id,
                    cmp.recurrence,
                    cmp.period_key,
                    cmp.task_title_snapshot,
                    cmp.completed_at
                ],
            )?;
        }

        Ok(())
    }

    fn apply_action_in_tx(
        tx: &Transaction<'_>,
        action: &HistoryAction,
        is_undo: bool,
    ) -> Result<Vec<WindowSyncAction>> {
        let now = Utc::now().to_rfc3339();
        let mut window_actions: Vec<WindowSyncAction> = Vec::new();

        match action {
            HistoryAction::CreateNote { snapshot } => {
                if is_undo {
                    tx.execute("DELETE FROM notes WHERE id = ?1", params![snapshot.note.id])?;
                    window_actions.push(WindowSyncAction::CloseNote(snapshot.note.id.clone()));
                } else {
                    Self::insert_note_snapshot_in_tx(tx, snapshot)?;
                    if !snapshot.note.archived && !snapshot.note.is_hidden {
                        window_actions.push(WindowSyncAction::OpenNote(snapshot.note.clone()));
                    }
                }
            }
            HistoryAction::DeleteNote { snapshot } => {
                if is_undo {
                    Self::insert_note_snapshot_in_tx(tx, snapshot)?;
                    if !snapshot.note.archived && !snapshot.note.is_hidden {
                        window_actions.push(WindowSyncAction::OpenNote(snapshot.note.clone()));
                    }
                } else {
                    tx.execute("DELETE FROM notes WHERE id = ?1", params![snapshot.note.id])?;
                    window_actions.push(WindowSyncAction::CloseNote(snapshot.note.id.clone()));
                }
            }
            HistoryAction::UpdateNote { before, after } => {
                let target = if is_undo { before } else { after };
                let other = if is_undo { after } else { before };

                tx.execute(
                    "UPDATE notes
                     SET title = ?2, content = ?3, recurrence = ?4, color = ?5,
                         pinned = ?6, archived = ?7, is_hidden = ?8, always_on_top = ?9,
                         opacity = ?10, updated_at = ?11
                     WHERE id = ?1",
                    params![
                        target.id,
                        target.title,
                        target.content,
                        target.recurrence,
                        target.color,
                        target.pinned as i32,
                        target.archived as i32,
                        target.is_hidden as i32,
                        target.always_on_top as i32,
                        target.opacity,
                        now
                    ],
                )?;

                if target.always_on_top != other.always_on_top {
                    window_actions.push(WindowSyncAction::SetAlwaysOnTop(
                        target.id.clone(),
                        target.always_on_top,
                    ));
                }
                if target.archived && !other.archived {
                    window_actions.push(WindowSyncAction::HideNote(target.id.clone()));
                } else if !target.archived && other.archived && !target.is_hidden {
                    window_actions.push(WindowSyncAction::OpenNote(target.clone()));
                }
            }
            HistoryAction::CreateTask { task } => {
                if is_undo {
                    tx.execute("DELETE FROM tasks WHERE id = ?1", params![task.id])?;
                } else {
                    tx.execute(
                        "INSERT OR REPLACE INTO tasks (id, note_id, title, details, position, completed, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![
                            task.id,
                            task.note_id,
                            task.title,
                            task.details,
                            task.position,
                            task.completed as i32,
                            task.created_at
                        ],
                    )?;
                }
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![task.note_id, now],
                )?;
            }
            HistoryAction::DeleteTask { task, completions } => {
                if is_undo {
                    tx.execute(
                        "INSERT OR REPLACE INTO tasks (id, note_id, title, details, position, completed, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![
                            task.id,
                            task.note_id,
                            task.title,
                            task.details,
                            task.position,
                            task.completed as i32,
                            task.created_at
                        ],
                    )?;
                    for cmp in completions {
                        tx.execute(
                            "INSERT OR REPLACE INTO task_completions (
                                id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
                            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                            params![
                                cmp.id,
                                cmp.task_id,
                                cmp.note_id,
                                cmp.recurrence,
                                cmp.period_key,
                                cmp.task_title_snapshot,
                                cmp.completed_at
                            ],
                        )?;
                    }
                } else {
                    tx.execute("DELETE FROM tasks WHERE id = ?1", params![task.id])?;
                }
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![task.note_id, now],
                )?;
            }
            HistoryAction::UpdateTask { before, after } => {
                let target = if is_undo { before } else { after };
                tx.execute(
                    "UPDATE tasks SET title = ?2, details = ?3 WHERE id = ?1",
                    params![target.id, target.title, target.details],
                )?;
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![target.note_id, now],
                )?;
            }
            HistoryAction::ReorderTasks {
                note_id,
                before_order,
                after_order,
            } => {
                let target_order = if is_undo { before_order } else { after_order };
                for (tid, pos) in target_order {
                    tx.execute(
                        "UPDATE tasks SET position = ?1 WHERE id = ?2 AND note_id = ?3",
                        params![pos, tid, note_id],
                    )?;
                }
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![note_id, now],
                )?;
            }
            HistoryAction::ToggleRegularTask {
                note_id,
                task_id,
                before_completed,
                after_completed,
            } => {
                let target_completed = if is_undo {
                    *before_completed
                } else {
                    *after_completed
                };
                tx.execute(
                    "UPDATE tasks SET completed = ?2 WHERE id = ?1",
                    params![task_id, target_completed as i32],
                )?;
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![note_id, now],
                )?;
            }
            HistoryAction::ToggleRecurringTask {
                note_id,
                task_id,
                period_key,
                before_record,
                after_record,
            } => {
                let target_record = if is_undo { before_record } else { after_record };
                tx.execute(
                    "DELETE FROM task_completions WHERE task_id = ?1 AND period_key = ?2",
                    params![task_id, period_key],
                )?;
                if let Some(cmp) = target_record {
                    tx.execute(
                        "INSERT OR REPLACE INTO task_completions (
                            id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![
                            cmp.id,
                            cmp.task_id,
                            cmp.note_id,
                            cmp.recurrence,
                            cmp.period_key,
                            cmp.task_title_snapshot,
                            cmp.completed_at
                        ],
                    )?;
                }
                tx.execute(
                    "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
                    params![note_id, now],
                )?;
            }
        }

        Ok(window_actions)
    }

    fn execute_history_step(
        &mut self,
        is_undo: bool,
    ) -> Result<(UndoRedoResult, Vec<WindowSyncAction>)> {
        let from_stack = if is_undo { "undo" } else { "redo" };
        let to_stack = if is_undo { "redo" } else { "undo" };

        let entry: Option<(i64, String, String)> = self
            .conn
            .query_row(
                "SELECT id, label, action_json
                 FROM undo_history
                 WHERE stack = ?1
                 ORDER BY id DESC
                 LIMIT 1",
                params![from_stack],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;

        let Some((entry_id, label, action_json)) = entry else {
            let status = self.get_history_status()?;
            return Ok((
                UndoRedoResult {
                    performed: false,
                    label: None,
                    affected_note_id: None,
                    status,
                },
                Vec::new(),
            ));
        };

        let action: HistoryAction = serde_json::from_str(&action_json)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        let affected_note_id = action.affected_note_id();
        let now = Utc::now().to_rfc3339();

        let tx = self.conn.transaction()?;
        let window_actions = Self::apply_action_in_tx(&tx, &action, is_undo)?;
        tx.execute("DELETE FROM undo_history WHERE id = ?1", params![entry_id])?;
        tx.execute(
            "INSERT INTO undo_history (stack, label, action_json, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![to_stack, label, action_json, now],
        )?;
        tx.commit()?;

        let status = self.get_history_status()?;
        Ok((
            UndoRedoResult {
                performed: true,
                label: Some(label),
                affected_note_id: Some(affected_note_id),
                status,
            },
            window_actions,
        ))
    }

    pub fn undo(&mut self) -> Result<(UndoRedoResult, Vec<WindowSyncAction>)> {
        self.execute_history_step(true)
    }

    pub fn redo(&mut self) -> Result<(UndoRedoResult, Vec<WindowSyncAction>)> {
        self.execute_history_step(false)
    }

    pub fn count_pending_daily_tasks(&self, daily_period_key: &str) -> Result<i64> {
        let total: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM tasks t
             JOIN notes n ON n.id = t.note_id
             WHERE n.archived = 0 AND n.kind = 'checklist' AND n.recurrence = 'daily'",
            [],
            |row| row.get(0),
        )?;
        let done: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM task_completions c
             JOIN tasks t ON t.id = c.task_id
             JOIN notes n ON n.id = t.note_id
             WHERE n.archived = 0 AND n.kind = 'checklist' AND n.recurrence = 'daily'
               AND c.period_key = ?1",
            params![daily_period_key],
            |row| row.get(0),
        )?;
        Ok((total - done).max(0))
    }

    pub fn export_backup(&self) -> Result<BackupSnapshot> {
        let data = self.get_all_data()?;
        Ok(BackupSnapshot {
            version: 1,
            exported_at: Utc::now().to_rfc3339(),
            notes: data.notes,
            tasks: data.tasks,
            completions: data.completions,
            preferences: data.preferences,
        })
    }

    pub fn import_backup(&mut self, backup: BackupSnapshot) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM undo_history", [])?;
        tx.execute("DELETE FROM task_completions", [])?;
        tx.execute("DELETE FROM tasks", [])?;
        tx.execute("DELETE FROM notes", [])?;

        for note in &backup.notes {
            tx.execute(
                "INSERT INTO notes (
                    id, title, kind, content, recurrence, color, pinned, archived,
                    x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                params![
                    note.id,
                    note.title,
                    note.kind,
                    note.content,
                    note.recurrence,
                    note.color,
                    note.pinned as i32,
                    note.archived as i32,
                    note.x,
                    note.y,
                    note.width,
                    note.height,
                    note.is_shaded as i32,
                    note.is_hidden as i32,
                    note.always_on_top as i32,
                    note.opacity,
                    note.created_at,
                    note.updated_at
                ],
            )?;
        }

        for task in &backup.tasks {
            tx.execute(
                "INSERT INTO tasks (id, note_id, title, details, position, completed, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    task.id,
                    task.note_id,
                    task.title,
                    task.details,
                    task.position,
                    task.completed as i32,
                    task.created_at
                ],
            )?;
        }

        for cmp in &backup.completions {
            tx.execute(
                "INSERT OR REPLACE INTO task_completions (
                    id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    cmp.id,
                    cmp.task_id,
                    cmp.note_id,
                    cmp.recurrence,
                    cmp.period_key,
                    cmp.task_title_snapshot,
                    cmp.completed_at
                ],
            )?;
        }

        let prefs_str =
            serde_json::to_string(&backup.preferences).unwrap_or_else(|_| "{}".to_string());
        tx.execute(
            "INSERT OR REPLACE INTO preferences (key, value_json) VALUES ('app_preferences', ?1)",
            params![prefs_str],
        )?;

        tx.commit()?;
        Ok(())
    }
}

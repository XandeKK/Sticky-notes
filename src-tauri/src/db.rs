use crate::models::{
    AppDataPayload, AppPreferences, BackupSnapshot, CompletionRecord, CreateNoteInput,
    CreateTaskInput, StickyNote, TaskItem, UpdateNoteInput, UpdateTaskInput,
};
use crate::recurrence::period_key_for_date;
use chrono::{Duration, Local, Utc};
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

const INIT_SQL: &str = include_str!("../migrations/001_init.sql");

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
        db.seed_if_empty()?;
        Ok(db)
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
                "INSERT INTO tasks (id, note_id, title, details, position, created_at)
                 VALUES (?1, 'note-daily-1', ?2, ?3, ?4, ?5)",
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
                "INSERT INTO tasks (id, note_id, title, details, position, created_at)
                 VALUES (?1, 'note-weekly-1', ?2, ?3, ?4, ?5)",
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
                "INSERT INTO tasks (id, note_id, title, details, position, created_at)
                 VALUES (?1, 'note-monthly-1', ?2, ?3, ?4, ?5)",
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

        let default_prefs = serde_json::to_string(&AppPreferences::default()).unwrap_or_else(|_| "{}".to_string());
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

    pub fn get_all_data(&self) -> Result<AppDataPayload> {
        let notes = self.get_all_notes()?;

        let mut task_stmt = self.conn.prepare(
            "SELECT id, note_id, title, details, position, created_at
             FROM tasks ORDER BY position ASC, created_at ASC",
        )?;
        let tasks = task_stmt
            .query_map([], |row| {
                Ok(TaskItem {
                    id: row.get(0)?,
                    note_id: row.get(1)?,
                    title: row.get(2)?,
                    details: row.get(3)?,
                    position: row.get(4)?,
                    created_at: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;

        let mut cmp_stmt = self.conn.prepare(
            "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
             FROM task_completions ORDER BY completed_at DESC",
        )?;
        let completions = cmp_stmt
            .query_map([], |row| {
                Ok(CompletionRecord {
                    id: row.get(0)?,
                    task_id: row.get(1)?,
                    note_id: row.get(2)?,
                    recurrence: row.get(3)?,
                    period_key: row.get(4)?,
                    task_title_snapshot: row.get(5)?,
                    completed_at: row.get(6)?,
                })
            })?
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
            Some(input.recurrence.unwrap_or_else(|| "daily".to_string()))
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

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO notes (
                id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11, 0, 0, ?12, 0.97, ?13, ?13)",
            params![
                id,
                input.title.trim(),
                kind,
                content,
                recurrence,
                color,
                pinned as i32,
                x,
                y,
                width,
                height,
                always_on_top as i32,
                now
            ],
        )?;

        if let Some(initial_tasks) = input.initial_tasks {
            for (idx, task_title) in initial_tasks.into_iter().enumerate() {
                let trimmed = task_title.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let tid = format!("task-{}", Uuid::new_v4().simple());
                tx.execute(
                    "INSERT INTO tasks (id, note_id, title, details, position, created_at)
                     VALUES (?1, ?2, ?3, '', ?4, ?5)",
                    params![tid, id, trimmed, idx as i32, now],
                )?;
            }
        }
        tx.commit()?;

        Ok(self.get_note(&id)?.expect("created note must exist"))
    }

    pub fn update_note(&self, input: UpdateNoteInput) -> Result<Option<StickyNote>> {
        let Some(mut note) = self.get_note(&input.id)? else {
            return Ok(None);
        };
        if let Some(title) = input.title {
            note.title = title;
        }
        if let Some(content) = input.content {
            note.content = content;
        }
        if let Some(rec) = input.recurrence {
            if note.kind == "checklist" {
                note.recurrence = Some(rec);
            }
        }
        if let Some(color) = input.color {
            note.color = color;
        }
        if let Some(pinned) = input.pinned {
            note.pinned = pinned;
        }
        if let Some(archived) = input.archived {
            note.archived = archived;
            if archived {
                note.is_hidden = true;
            }
        }
        if let Some(opacity) = input.opacity {
            note.opacity = opacity.clamp(0.70, 1.0);
        }
        note.updated_at = Utc::now().to_rfc3339();

        self.conn.execute(
            "UPDATE notes
             SET title = ?2, content = ?3, recurrence = ?4, color = ?5,
                 pinned = ?6, archived = ?7, is_hidden = ?8, opacity = ?9, updated_at = ?10
             WHERE id = ?1",
            params![
                note.id,
                note.title,
                note.content,
                note.recurrence,
                note.color,
                note.pinned as i32,
                note.archived as i32,
                note.is_hidden as i32,
                note.opacity,
                note.updated_at
            ],
        )?;

        Ok(Some(note))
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
        self.conn.execute(
            "UPDATE notes SET always_on_top = ?2 WHERE id = ?1",
            params![note_id, always_on_top as i32],
        )?;
        Ok(())
    }

    pub fn set_note_shaded(&self, note_id: &str, shaded: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE notes SET is_shaded = ?2 WHERE id = ?1",
            params![note_id, shaded as i32],
        )?;
        Ok(())
    }

    pub fn delete_note(&self, note_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM notes WHERE id = ?1", params![note_id])?;
        Ok(())
    }

    pub fn create_task(&self, input: CreateTaskInput) -> Result<TaskItem> {
        let id = format!("task-{}", Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let next_pos: i32 = self.conn.query_row(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM tasks WHERE note_id = ?1",
            params![input.note_id],
            |row| row.get(0),
        )?;
        let title = input.title.trim().to_string();
        let details = input.details.unwrap_or_default().trim().to_string();

        self.conn.execute(
            "INSERT INTO tasks (id, note_id, title, details, position, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, input.note_id, title, details, next_pos, now],
        )?;
        self.conn.execute(
            "UPDATE notes SET updated_at = ?2 WHERE id = ?1",
            params![input.note_id, now],
        )?;

        Ok(TaskItem {
            id,
            note_id: input.note_id,
            title,
            details,
            position: next_pos,
            created_at: now,
        })
    }

    pub fn update_task(&self, input: UpdateTaskInput) -> Result<()> {
        let existing: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT title, details FROM tasks WHERE id = ?1",
                params![input.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((cur_title, cur_details)) = existing else {
            return Ok(());
        };
        let next_title = input
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or(cur_title);
        let next_details = input
            .details
            .map(|d| d.trim().to_string())
            .unwrap_or(cur_details);
        self.conn.execute(
            "UPDATE tasks SET title = ?2, details = ?3 WHERE id = ?1",
            params![input.id, next_title, next_details],
        )?;
        Ok(())
    }

    pub fn delete_task(&self, task_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM tasks WHERE id = ?1", params![task_id])?;
        Ok(())
    }

    pub fn reorder_tasks(&mut self, note_id: &str, ordered_ids: &[String]) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (idx, tid) in ordered_ids.iter().enumerate() {
            tx.execute(
                "UPDATE tasks SET position = ?1 WHERE id = ?2 AND note_id = ?3",
                params![idx as i32, tid, note_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Toggles completion strictly for the given local `period_key` without altering
    /// any historical completion records from other periods.
    pub fn toggle_task_completion(
        &self,
        note_id: &str,
        task_id: &str,
        period_key: &str,
    ) -> Result<bool> {
        let existing: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM task_completions WHERE task_id = ?1 AND period_key = ?2",
                params![task_id, period_key],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(cmp_id) = existing {
            self.conn.execute(
                "DELETE FROM task_completions WHERE id = ?1",
                params![cmp_id],
            )?;
            return Ok(false);
        }

        let Some(note) = self.get_note(note_id)? else {
            return Ok(false);
        };
        let recurrence = note.recurrence.unwrap_or_else(|| "daily".to_string());
        let task_title: String = self
            .conn
            .query_row(
                "SELECT title FROM tasks WHERE id = ?1",
                params![task_id],
                |row| row.get(0),
            )
            .unwrap_or_else(|_| "Task".to_string());

        let cmp_id = format!("cmp-{}", Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO task_completions (id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![cmp_id, task_id, note_id, recurrence, period_key, task_title, now],
        )?;
        Ok(true)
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
                "INSERT INTO tasks (id, note_id, title, details, position, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    task.id,
                    task.note_id,
                    task.title,
                    task.details,
                    task.position,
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

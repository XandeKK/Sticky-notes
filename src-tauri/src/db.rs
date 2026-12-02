use rusqlite::{params, Connection, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

const INIT_SQL: &str = include_str!("../migrations/001_init.sql");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteWindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub z_index: i32,
    pub is_floating: bool,
    pub is_minimized: bool,
    pub is_hidden: bool,
    pub always_on_top: bool,
    pub opacity: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyNote {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub content: String,
    pub recurrence: Option<String>,
    pub color: String,
    pub icon: String,
    pub pinned: bool,
    pub archived: bool,
    pub created_at: String,
    pub updated_at: String,
    pub geometry: NoteWindowGeometry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItem {
    pub id: String,
    pub note_id: String,
    pub title: String,
    pub details: String,
    pub position: i32,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionRecord {
    pub id: String,
    pub task_id: String,
    pub note_id: String,
    pub recurrence: String,
    pub period_key: String,
    pub task_title_snapshot: String,
    pub completed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDataSnapshot {
    pub version: i32,
    pub exported_at: String,
    pub notes: Vec<StickyNote>,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
    pub preferences: serde_json::Value,
}

pub struct Database {
    conn: Connection,
}

impl Database {
    pub fn open_default() -> Result<Self> {
        let mut dir: PathBuf = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
        dir.push("smart-sticky-notes");
        let _ = fs::create_dir_all(&dir);
        let db_path = dir.join("notes.db");
        let conn = Connection::open(db_path)?;
        conn.execute_batch(INIT_SQL)?;
        Ok(Self { conn })
    }

    pub fn load_snapshot(&self) -> Result<Option<AppDataSnapshot>> {
        let mut note_stmt = self.conn.prepare(
            "SELECT id, title, kind, content, recurrence, color, icon, pinned, archived,
                    x, y, width, height, z_index, is_floating, is_minimized, is_hidden,
                    always_on_top, opacity, created_at, updated_at
             FROM notes ORDER BY pinned DESC, updated_at DESC",
        )?;

        let notes: Vec<StickyNote> = note_stmt
            .query_map([], |row| {
                Ok(StickyNote {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    kind: row.get(2)?,
                    content: row.get(3)?,
                    recurrence: row.get(4)?,
                    color: row.get(5)?,
                    icon: row.get(6)?,
                    pinned: row.get::<_, i32>(7)? != 0,
                    archived: row.get::<_, i32>(8)? != 0,
                    geometry: NoteWindowGeometry {
                        x: row.get(9)?,
                        y: row.get(10)?,
                        width: row.get(11)?,
                        height: row.get(12)?,
                        z_index: row.get(13)?,
                        is_floating: row.get::<_, i32>(14)? != 0,
                        is_minimized: row.get::<_, i32>(15)? != 0,
                        is_hidden: row.get::<_, i32>(16)? != 0,
                        always_on_top: row.get::<_, i32>(17)? != 0,
                        opacity: row.get(18)?,
                    },
                    created_at: row.get(19)?,
                    updated_at: row.get(20)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;

        if notes.is_empty() {
            return Ok(None);
        }

        let mut task_stmt = self.conn.prepare(
            "SELECT id, note_id, title, details, position, created_at
             FROM tasks ORDER BY position ASC",
        )?;
        let tasks: Vec<TaskItem> = task_stmt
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
             FROM task_completions",
        )?;
        let completions: Vec<CompletionRecord> = cmp_stmt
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

        let prefs_json: String = self
            .conn
            .query_row(
                "SELECT value_json FROM preferences WHERE key = 'app_preferences'",
                [],
                |row| row.get(0),
            )
            .unwrap_or_else(|_| "{}".to_string());

        let preferences = serde_json::from_str(&prefs_json).unwrap_or_else(|_| serde_json::json!({}));

        Ok(Some(AppDataSnapshot {
            version: 1,
            exported_at: chrono::Utc::now().to_rfc3339(),
            notes,
            tasks,
            completions,
            preferences,
        }))
    }

    pub fn save_snapshot(&mut self, snapshot: &AppDataSnapshot) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM task_completions", [])?;
        tx.execute("DELETE FROM tasks", [])?;
        tx.execute("DELETE FROM notes", [])?;

        for note in &snapshot.notes {
            tx.execute(
                "INSERT INTO notes (
                    id, title, kind, content, recurrence, color, icon, pinned, archived,
                    x, y, width, height, z_index, is_floating, is_minimized, is_hidden,
                    always_on_top, opacity, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
                params![
                    note.id,
                    note.title,
                    note.kind,
                    note.content,
                    note.recurrence,
                    note.color,
                    note.icon,
                    note.pinned as i32,
                    note.archived as i32,
                    note.geometry.x,
                    note.geometry.y,
                    note.geometry.width,
                    note.geometry.height,
                    note.geometry.z_index,
                    note.geometry.is_floating as i32,
                    note.geometry.is_minimized as i32,
                    note.geometry.is_hidden as i32,
                    note.geometry.always_on_top as i32,
                    note.geometry.opacity,
                    note.created_at,
                    note.updated_at,
                ],
            )?;
        }

        for task in &snapshot.tasks {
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

        let prefs_str = serde_json::to_string(&snapshot.preferences).unwrap_or_else(|_| "{}".to_string());
        tx.execute(
            "INSERT OR REPLACE INTO preferences (key, value_json) VALUES ('app_preferences', ?1)",
            params![prefs_str],
        )?;

        tx.commit()
    }
}

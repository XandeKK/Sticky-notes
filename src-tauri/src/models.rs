use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyNote {
    pub id: String,
    pub title: String,
    pub kind: String, // "text" | "checklist"
    pub content: String,
    pub recurrence: Option<String>, // "daily" | "weekly" | "monthly" | None
    pub color: String,              // "paper" | "butter" | "sage" | "sky" | "rose" | "lavender"
    pub pinned: bool,
    pub archived: bool,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub is_shaded: bool,
    pub is_hidden: bool,
    pub always_on_top: bool,
    pub opacity: f64,
    pub created_at: String,
    pub updated_at: String,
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
pub struct AppPreferences {
    pub theme: String, // "light" | "dark"
    pub weekly_reset_day: u32,
    pub start_minimized: bool,
    pub launch_at_login: bool,
    pub enable_notifications: bool,
    pub default_always_on_top: bool,
    pub window_transparency: bool,
    pub global_shortcut: String,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            theme: "light".to_string(),
            weekly_reset_day: 1, // Monday
            start_minimized: false,
            launch_at_login: false,
            enable_notifications: false,
            default_always_on_top: false,
            window_transparency: true,
            global_shortcut: "Ctrl+Alt+N".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDataPayload {
    pub notes: Vec<StickyNote>,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
    pub preferences: AppPreferences,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSnapshot {
    pub version: i32,
    pub exported_at: String,
    pub notes: Vec<StickyNote>,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
    pub preferences: AppPreferences,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteInput {
    pub title: String,
    pub kind: String,
    pub content: Option<String>,
    pub recurrence: Option<String>,
    pub color: Option<String>,
    pub pinned: Option<bool>,
    pub always_on_top: Option<bool>,
    pub initial_tasks: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNoteInput {
    pub id: String,
    pub title: Option<String>,
    pub content: Option<String>,
    pub recurrence: Option<String>,
    pub color: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub opacity: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub note_id: String,
    pub title: String,
    pub details: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInput {
    pub id: String,
    pub title: Option<String>,
    pub details: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub display_server: String,
    pub desktop_env: String,
    pub db_path: String,
}

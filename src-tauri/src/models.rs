use serde::{Deserialize, Deserializer, Serialize};

fn default_true() -> bool {
    true
}
fn default_false() -> bool {
    false
}
fn default_theme() -> String {
    "light".to_string()
}
fn default_weekly_reset_day() -> u32 {
    1
}
fn default_global_shortcut() -> String {
    "Ctrl+Alt+N".to_string()
}
fn default_reminder_time() -> String {
    "09:00".to_string()
}
fn default_background_sync_interval_mins() -> u32 {
    15
}
fn default_sidebar_position() -> String {
    "right".to_string()
}
fn default_sidebar_horizontal_align() -> String {
    "edge".to_string()
}
fn default_sidebar_vertical_align() -> String {
    "center".to_string()
}
fn default_sidebar_monitor() -> String {
    "primary".to_string()
}
fn default_sidebar_width() -> i32 {
    280
}
fn default_sidebar_collapsed_width() -> i32 {
    44
}
fn default_sidebar_vertical_offset() -> i32 {
    0
}
fn default_sidebar_edge_offset() -> i32 {
    0
}
fn default_sidebar_auto_hide_delay_ms() -> u64 {
    450
}
fn default_sidebar_opacity() -> f64 {
    0.94
}

/// Deserializes a JSON field into `Option<Option<T>>` so that:
/// - Omitted key -> `None` (leave unchanged in PATCH update)
/// - Explicit `null` -> `Some(None)` (clear field)
/// - Explicit value -> `Some(Some(val))` (update field)
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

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
    #[serde(default)]
    pub completed: bool,
    /// Optional specific weekdays (0 = Sunday, 1 = Monday, ..., 6 = Saturday).
    #[serde(default)]
    pub schedule_days: Vec<u8>,
    /// Optional day of month (1..=31) for monthly recurring tasks (e.g. haircut on the 1st/15th).
    #[serde(default)]
    pub schedule_day_of_month: Option<u8>,
    /// Optional per-task recurrence override ("daily" | "weekly" | "monthly").
    #[serde(default)]
    pub schedule_recurrence: Option<String>,
    /// Optional local 24-hour reminder time in "HH:MM" format (e.g., "09:00", "18:30").
    #[serde(default)]
    pub reminder_time: Option<String>,
    /// Whether notifications/reminders are enabled for this task.
    #[serde(default = "default_true")]
    pub reminder_enabled: bool,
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
    #[serde(default = "default_theme")]
    pub theme: String, // "light" | "dark"
    #[serde(default = "default_weekly_reset_day")]
    pub weekly_reset_day: u32,
    #[serde(default = "default_false")]
    pub start_minimized: bool,
    #[serde(default = "default_false")]
    pub launch_at_login: bool,
    #[serde(default = "default_true")]
    pub enable_notifications: bool,
    #[serde(default = "default_reminder_time")]
    pub default_reminder_time: String, // "HH:MM" 24-hour local time
    #[serde(default = "default_true")]
    pub notify_scheduled_tasks: bool,
    #[serde(default = "default_true")]
    pub background_sync_enabled: bool,
    #[serde(default = "default_background_sync_interval_mins")]
    pub background_sync_interval_mins: u32,
    #[serde(default = "default_false")]
    pub default_always_on_top: bool,
    #[serde(default = "default_true")]
    pub window_transparency: bool,
    #[serde(default = "default_global_shortcut")]
    pub global_shortcut: String,

    // Desktop Edge Sidebar preferences (all persisted in SQLite `preferences` table)
    #[serde(default = "default_true")]
    pub sidebar_enabled: bool,
    #[serde(default = "default_sidebar_position")]
    pub sidebar_position: String, // "right" | "left"
    #[serde(default = "default_sidebar_horizontal_align")]
    pub sidebar_horizontal_align: String, // "edge" | "floating"
    #[serde(default = "default_sidebar_vertical_align")]
    pub sidebar_vertical_align: String, // "top" | "center" | "bottom"
    #[serde(default = "default_sidebar_monitor")]
    pub sidebar_monitor: String, // "primary" | monitor name
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: i32, // 220..400 px when expanded
    #[serde(default = "default_sidebar_collapsed_width")]
    pub sidebar_collapsed_width: i32, // 14..64 px when collapsed (always keeps activation strip visible)
    #[serde(default = "default_sidebar_vertical_offset")]
    pub sidebar_vertical_offset: i32, // px offset (-300..300)
    #[serde(default = "default_sidebar_edge_offset")]
    pub sidebar_edge_offset: i32, // px distance from selected screen edge (0..64)
    #[serde(default = "default_true")]
    pub sidebar_auto_hide: bool,
    #[serde(default = "default_sidebar_auto_hide_delay_ms")]
    pub sidebar_auto_hide_delay_ms: u64, // 150..2000 ms delay before collapsing
    #[serde(default = "default_true")]
    pub sidebar_expand_on_hover: bool,
    #[serde(default = "default_false")]
    pub sidebar_pinned: bool,
    #[serde(default = "default_sidebar_opacity")]
    pub sidebar_opacity: f64, // 0.65..1.0
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            weekly_reset_day: default_weekly_reset_day(),
            start_minimized: false,
            launch_at_login: false,
            enable_notifications: true,
            default_reminder_time: default_reminder_time(),
            notify_scheduled_tasks: true,
            background_sync_enabled: true,
            background_sync_interval_mins: default_background_sync_interval_mins(),
            default_always_on_top: false,
            window_transparency: true,
            global_shortcut: default_global_shortcut(),
            sidebar_enabled: true,
            sidebar_position: default_sidebar_position(),
            sidebar_horizontal_align: default_sidebar_horizontal_align(),
            sidebar_vertical_align: default_sidebar_vertical_align(),
            sidebar_monitor: default_sidebar_monitor(),
            sidebar_width: default_sidebar_width(),
            sidebar_collapsed_width: default_sidebar_collapsed_width(),
            sidebar_vertical_offset: default_sidebar_vertical_offset(),
            sidebar_edge_offset: default_sidebar_edge_offset(),
            sidebar_auto_hide: true,
            sidebar_auto_hide_delay_ms: default_sidebar_auto_hide_delay_ms(),
            sidebar_expand_on_hover: true,
            sidebar_pinned: false,
            sidebar_opacity: default_sidebar_opacity(),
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

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskInput {
    pub note_id: String,
    pub title: String,
    pub details: Option<String>,
    #[serde(default)]
    pub schedule_days: Option<Vec<u8>>,
    #[serde(default)]
    pub schedule_day_of_month: Option<u8>,
    #[serde(default)]
    pub schedule_recurrence: Option<String>,
    #[serde(default)]
    pub reminder_time: Option<String>,
    #[serde(default)]
    pub reminder_enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTaskInput {
    pub id: String,
    pub title: Option<String>,
    pub details: Option<String>,
    #[serde(default)]
    pub schedule_days: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub schedule_day_of_month: Option<Option<u8>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub schedule_recurrence: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub reminder_time: Option<Option<String>>,
    #[serde(default)]
    pub reminder_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DueReminder {
    pub occurrence_key: String,
    pub task_id: String,
    pub note_id: String,
    pub note_title: String,
    pub task_title: String,
    pub schedule_label: String,
    pub reminder_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSyncOutcome {
    pub synced: bool,
    pub sync_error: Option<String>,
    pub pushed_count: usize,
    pub pulled_added: usize,
    pub pulled_updated: usize,
    pub pulled_deleted: usize,
    pub reminders: Vec<DueReminder>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub name: String,
    pub index: usize,
    pub is_primary: bool,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub logical_x: i32,
    pub logical_y: i32,
    pub logical_width: u32,
    pub logical_height: u32,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub display_server: String,
    pub desktop_env: String,
    pub db_path: String,
    pub alt_tab_behavior: String,
    pub sidebar_position_status: String,
    pub monitors: Vec<MonitorInfo>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarGeometrySnapshot {
    pub expanded: bool,
    pub configured_collapsed_width: i32,
    pub configured_expanded_width: i32,
    pub actual_width_before: i32,
    pub target_width: i32,
    pub target_height: i32,
    pub target_x: i32,
    pub target_y: i32,
    pub seq: u64,
    pub position_status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStatus {
    pub can_undo: bool,
    pub can_redo: bool,
    pub undo_label: Option<String>,
    pub redo_label: Option<String>,
    pub undo_count: usize,
    pub redo_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoRedoResult {
    pub performed: bool,
    pub label: Option<String>,
    pub affected_note_id: Option<String>,
    pub status: HistoryStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub platform: String, // "linux" | "android" | "desktop"
    pub is_mobile: bool,
    pub supports_multi_window: bool,
    pub supports_sidebar: bool,
    pub supports_system_tray: bool,
    pub supports_global_shortcut: bool,
}

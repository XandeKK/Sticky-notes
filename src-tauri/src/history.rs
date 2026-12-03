use crate::models::{CompletionRecord, StickyNote, TaskItem};
use serde::{Deserialize, Serialize};

/// Complete atomic snapshot of a note (or checklist) together with all its tasks and
/// completion history, enabling lossless Undo/Redo of Create Note and Delete Note operations.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSnapshot {
    pub note: StickyNote,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
}

/// Reversible, SQLite-serializable user operations stored in the `undo_history` table.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HistoryAction {
    CreateNote {
        snapshot: NoteSnapshot,
    },
    DeleteNote {
        snapshot: NoteSnapshot,
    },
    UpdateNote {
        before: StickyNote,
        after: StickyNote,
    },
    CreateTask {
        task: TaskItem,
    },
    DeleteTask {
        task: TaskItem,
        completions: Vec<CompletionRecord>,
    },
    UpdateTask {
        before: TaskItem,
        after: TaskItem,
    },
    ReorderTasks {
        note_id: String,
        before_order: Vec<(String, i32)>,
        after_order: Vec<(String, i32)>,
    },
    ToggleRegularTask {
        note_id: String,
        task_id: String,
        before_completed: bool,
        after_completed: bool,
    },
    ToggleRecurringTask {
        note_id: String,
        task_id: String,
        period_key: String,
        before_record: Option<CompletionRecord>,
        after_record: Option<CompletionRecord>,
    },
}

impl HistoryAction {
    pub fn affected_note_id(&self) -> String {
        match self {
            HistoryAction::CreateNote { snapshot } | HistoryAction::DeleteNote { snapshot } => {
                snapshot.note.id.clone()
            }
            HistoryAction::UpdateNote { after, .. } => after.id.clone(),
            HistoryAction::CreateTask { task } | HistoryAction::DeleteTask { task, .. } => {
                task.note_id.clone()
            }
            HistoryAction::UpdateTask { after, .. } => after.note_id.clone(),
            HistoryAction::ReorderTasks { note_id, .. }
            | HistoryAction::ToggleRegularTask { note_id, .. }
            | HistoryAction::ToggleRecurringTask { note_id, .. } => note_id.clone(),
        }
    }
}

/// Native window lifecycle side-effects produced by an Undo or Redo operation,
/// applied by `main.rs` after the SQLite transaction commits.
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub enum WindowSyncAction {
    OpenNote(StickyNote),
    CloseNote(String),
    HideNote(String),
    SetAlwaysOnTop(String, bool),
}

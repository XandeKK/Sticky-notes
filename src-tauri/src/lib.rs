mod db;
mod db_sync;
mod history;
mod models;
mod recurrence;
mod reminders;
mod sync;
mod sync_crypto;
mod sync_transport;

#[cfg(test)]
mod sync_tests;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod linux_wm;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod plasma_wayland;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod tray;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod windows;

#[cfg(any(target_os = "android", target_os = "ios"))]
mod mobile_platform;

use db::Database;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use history::WindowSyncAction;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use models::{MonitorInfo, SidebarGeometrySnapshot};
use models::{
    AppDataPayload, AppPreferences, BackupSnapshot, CreateNoteInput, CreateTaskInput, DueReminder,
    HistoryStatus, PlatformInfo, StickyNote, SystemInfo, TaskItem, UndoRedoResult, UpdateNoteInput,
    UpdateTaskInput,
};
use std::sync::{Arc, Mutex};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use sync::{PairingSessionInfo, SyncServerInfo};
use sync::{
    ConflictResolutionChoice, ConflictResolutionInput, DiscoveredLanPeer, InitialSyncPreview,
    InitialSyncStrategy, ManualMergeFields, PersistedSyncConflict, SyncBackupInfo,
    SyncHistoryEntry, SyncPeerInfo, SyncStatusSummary,
};
use sync_transport::{
    DeltaSyncSummaryResult, InitialSyncExecutionResult, PairPollResult, PairRequestAck, SyncManager,
};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::WindowEvent;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

struct AppState {
    db: Arc<Mutex<Database>>,
    sync: Arc<SyncManager>,
}

fn emit_history_changed(app: &AppHandle, db: &Arc<Mutex<Database>>) {
    if let Ok(guard) = db.lock() {
        if let Ok(status) = guard.get_history_status() {
            let _ = app.emit("history-changed", status);
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn apply_window_sync_actions(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    actions: Vec<WindowSyncAction>,
) {
    for action in actions {
        match action {
            WindowSyncAction::OpenNote(note) => {
                let _ = windows::open_note_window(app, db, &note);
            }
            WindowSyncAction::CloseNote(note_id) => {
                windows::close_note_window_permanently(app, &note_id);
            }
            WindowSyncAction::HideNote(note_id) => {
                let _ = windows::hide_note_window(app, db, &note_id);
            }
            WindowSyncAction::SetAlwaysOnTop(note_id, on_top) => {
                let label = windows::note_window_label(&note_id);
                if let Some(win) = app.get_webview_window(&label) {
                    let _ = win.set_always_on_top(on_top);
                }
            }
        }
    }
}

// ============================================================================
// Shared Cross-Platform Tauri Commands (Linux Desktop + Android Mobile)
// ============================================================================

#[tauri::command]
fn get_platform_info() -> PlatformInfo {
    #[cfg(target_os = "android")]
    {
        PlatformInfo {
            platform: "android".to_string(),
            is_mobile: true,
            supports_multi_window: false,
            supports_sidebar: false,
            supports_system_tray: false,
            supports_global_shortcut: false,
        }
    }
    #[cfg(target_os = "ios")]
    {
        PlatformInfo {
            platform: "ios".to_string(),
            is_mobile: true,
            supports_multi_window: false,
            supports_sidebar: false,
            supports_system_tray: false,
            supports_global_shortcut: false,
        }
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        PlatformInfo {
            platform: if cfg!(target_os = "linux") {
                "linux".to_string()
            } else {
                "desktop".to_string()
            },
            is_mobile: false,
            supports_multi_window: true,
            supports_sidebar: true,
            supports_system_tray: true,
            supports_global_shortcut: true,
        }
    }
}

#[tauri::command]
fn get_all_data(state: State<'_, AppState>) -> Result<AppDataPayload, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.get_all_data().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_note(state: State<'_, AppState>, note_id: String) -> Result<Option<StickyNote>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.get_note(&note_id).map_err(|e| e.to_string())
}

#[tauri::command]
fn create_note(
    app: AppHandle,
    state: State<'_, AppState>,
    input: CreateNoteInput,
    open_window: Option<bool>,
) -> Result<StickyNote, String> {
    let created = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.create_note(input).map_err(|e| e.to_string())?
    };

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if open_window.unwrap_or(true) {
        let _ = windows::open_note_window(&app, &state.db, &created);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = open_window;

    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(created)
}

#[tauri::command]
fn update_note(
    app: AppHandle,
    state: State<'_, AppState>,
    input: UpdateNoteInput,
) -> Result<Option<StickyNote>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let archived_now = input.archived == Some(true);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let note_id = input.id.clone();

    let updated = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.update_note(input).map_err(|e| e.to_string())?
    };

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if archived_now {
        let _ = windows::hide_note_window(&app, &state.db, &note_id);
    }

    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(updated)
}

#[tauri::command]
fn delete_note(app: AppHandle, state: State<'_, AppState>, note_id: String) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    windows::close_note_window_permanently(&app, &note_id);

    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.delete_note(&note_id).map_err(|e| e.to_string())?;
    }
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(())
}

#[tauri::command]
fn create_task(
    app: AppHandle,
    state: State<'_, AppState>,
    input: CreateTaskInput,
) -> Result<TaskItem, String> {
    let task = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.create_task(input).map_err(|e| e.to_string())?
    };
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(task)
}

#[tauri::command]
fn update_task(
    app: AppHandle,
    state: State<'_, AppState>,
    input: UpdateTaskInput,
) -> Result<(), String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.update_task(input).map_err(|e| e.to_string())?;
    }
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(())
}

#[tauri::command]
fn delete_task(app: AppHandle, state: State<'_, AppState>, task_id: String) -> Result<(), String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.delete_task(&task_id).map_err(|e| e.to_string())?;
    }
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(())
}

#[tauri::command]
fn reorder_tasks(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
    ordered_ids: Vec<String>,
) -> Result<(), String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .reorder_tasks(&note_id, &ordered_ids)
            .map_err(|e| e.to_string())?;
    }
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(())
}

#[tauri::command]
fn toggle_task_completion(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
    task_id: String,
    period_key: String,
) -> Result<bool, String> {
    let completed = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .toggle_task_completion(&note_id, &task_id, &period_key)
            .map_err(|e| e.to_string())?
    };
    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(completed)
}

#[tauri::command]
fn get_history_status(state: State<'_, AppState>) -> Result<HistoryStatus, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.get_history_status().map_err(|e| e.to_string())
}

#[tauri::command]
fn undo_action(app: AppHandle, state: State<'_, AppState>) -> Result<UndoRedoResult, String> {
    let (result, _window_actions) = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.undo().map_err(|e| e.to_string())?
    };
    if result.performed {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        apply_window_sync_actions(&app, &state.db, _window_actions);

        let _ = app.emit("notes-changed", ());
        let _ = app.emit(
            "history-applied",
            serde_json::json!({
                "action": "undo",
                "affectedNoteId": result.affected_note_id,
                "label": result.label
            }),
        );
        state.sync.notify_local_change();
    }
    let _ = app.emit("history-changed", &result.status);
    Ok(result)
}

#[tauri::command]
fn redo_action(app: AppHandle, state: State<'_, AppState>) -> Result<UndoRedoResult, String> {
    let (result, _window_actions) = {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.redo().map_err(|e| e.to_string())?
    };
    if result.performed {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        apply_window_sync_actions(&app, &state.db, _window_actions);

        let _ = app.emit("notes-changed", ());
        let _ = app.emit(
            "history-applied",
            serde_json::json!({
                "action": "redo",
                "affectedNoteId": result.affected_note_id,
                "label": result.label
            }),
        );
        state.sync.notify_local_change();
    }
    let _ = app.emit("history-changed", &result.status);
    Ok(result)
}

// ============================================================================
// Phase 2 Synchronization Commands (Shared Cross-Platform)
// ============================================================================

#[tauri::command]
fn get_sync_status(state: State<'_, AppState>) -> Result<SyncStatusSummary, String> {
    state.sync.get_status()
}

#[tauri::command]
fn update_device_name(
    state: State<'_, AppState>,
    device_name: String,
) -> Result<SyncStatusSummary, String> {
    {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .update_device_name(&device_name)
            .map_err(|e| e.to_string())?;
    }
    let _ = state.sync.emit_sync_status();
    state.sync.get_status()
}

#[tauri::command]
fn get_sync_peers(state: State<'_, AppState>) -> Result<Vec<SyncPeerInfo>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.list_sync_peers().map_err(|e| e.to_string())
}

#[tauri::command]
fn revoke_sync_peer(
    state: State<'_, AppState>,
    peer_device_id: String,
) -> Result<SyncStatusSummary, String> {
    let revoked = {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .revoke_sync_peer(&peer_device_id)
            .map_err(|e| e.to_string())?
    };
    if !revoked {
        return Err("Paired device not found.".to_string());
    }
    state.sync.set_live_state(
        Some("disconnected"),
        Some("Disconnected"),
        Some("Device access revoked. Re-pair to synchronize again."),
        None,
    );
    state.sync.get_status()
}

#[tauri::command]
fn get_sync_history(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<SyncHistoryEntry>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard
        .list_sync_history(limit.unwrap_or(50).min(200))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_sync_backups(state: State<'_, AppState>) -> Result<Vec<SyncBackupInfo>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.list_sync_backups().map_err(|e| e.to_string())
}

#[tauri::command]
fn restore_sync_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    backup_id: String,
) -> Result<SyncStatusSummary, String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.restore_sync_backup(&backup_id)?;
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        windows::restore_startup_windows(&app, &state.db);
        let _ = windows::apply_sidebar_preferences(&app, &state.db);
    }

    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    state.sync.get_status()
}

#[tauri::command]
fn get_sync_conflicts(state: State<'_, AppState>) -> Result<Vec<PersistedSyncConflict>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard
        .list_unresolved_conflicts()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn resolve_sync_conflict(
    app: AppHandle,
    state: State<'_, AppState>,
    conflict_id: String,
    choice: ConflictResolutionChoice,
    manual: Option<ManualMergeFields>,
) -> Result<SyncStatusSummary, String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.resolve_persisted_conflict(&conflict_id, choice, manual)?;
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        windows::restore_startup_windows(&app, &state.db);
    }

    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    state.sync.get_status()
}

#[tauri::command]
async fn discover_lan_peers() -> Result<Vec<DiscoveredLanPeer>, String> {
    Ok(sync_transport::discover_lan_peers().await)
}

#[tauri::command]
async fn request_device_pairing(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    pairing_code: String,
    session_id: Option<String>,
) -> Result<PairRequestAck, String> {
    sync_transport::request_device_pairing(&state.sync, host, port, pairing_code, session_id).await
}

#[tauri::command]
async fn poll_pairing_status(state: State<'_, AppState>) -> Result<PairPollResult, String> {
    sync_transport::poll_pairing_status(&state.sync).await
}

#[tauri::command]
async fn preview_initial_sync(
    state: State<'_, AppState>,
    peer_device_id: String,
    strategy: InitialSyncStrategy,
) -> Result<InitialSyncPreview, String> {
    sync_transport::preview_initial_sync(&state.sync, &peer_device_id, strategy).await
}

#[tauri::command]
async fn execute_initial_sync(
    state: State<'_, AppState>,
    peer_device_id: String,
    strategy: InitialSyncStrategy,
    resolutions: Vec<ConflictResolutionInput>,
) -> Result<InitialSyncExecutionResult, String> {
    sync_transport::execute_initial_sync(&state.sync, &peer_device_id, strategy, resolutions).await
}

#[tauri::command]
fn cancel_initial_sync(state: State<'_, AppState>) -> Result<SyncStatusSummary, String> {
    state.sync.set_live_state(
        None,
        None,
        Some("Initial synchronization canceled. Local data was left unchanged."),
        None,
    );
    state.sync.get_status()
}

#[tauri::command]
async fn trigger_sync_now(
    state: State<'_, AppState>,
    peer_device_id: Option<String>,
) -> Result<DeltaSyncSummaryResult, String> {
    // Check whether we have an outbound client peer token (Android/client role)
    // vs. Linux desktop LAN server role (which broadcasts a WebSocket wake-up signal).
    let has_outbound_client = {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        let peers = guard.list_sync_peers().map_err(|e| e.to_string())?;
        let target_id = peer_device_id.clone().or_else(|| {
            peers
                .iter()
                .find(|p| p.revoked_at.is_none())
                .map(|p| p.peer_device_id.clone())
        });
        match target_id {
            Some(id) => guard
                .get_peer_credentials(&id)
                .map_err(|e| e.to_string())?
                .and_then(|c| c.auth_token_client)
                .is_some(),
            None => false,
        }
    };

    if has_outbound_client {
        return sync_transport::trigger_incremental_sync(&state.sync, peer_device_id, true).await;
    }

    // Linux LAN Server role: notify any connected mobile clients over WebSocket to sync immediately
    let active_peer = {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .list_sync_peers()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|p| p.revoked_at.is_none())
    };
    match active_peer {
        Some(peer) => {
            if !peer.initial_sync_completed {
                return Err(
                    "Complete the Initial Synchronization Wizard on your paired phone first."
                        .to_string(),
                );
            }
            let _ = state.sync.ws_tx.send("sync_requested".to_string());
            state.sync.set_live_state(
                Some("up_to_date"),
                Some("Up to date"),
                Some(&format!("Signaled {} over LAN to synchronize now.", peer.peer_name)),
                None,
            );
            Ok(DeltaSyncSummaryResult {
                peer_device_id: peer.peer_device_id,
                peer_name: peer.peer_name,
                pushed_count: 0,
                pulled_added: 0,
                pulled_updated: 0,
                pulled_deleted: 0,
                conflicts_detected: 0,
            })
        }
        None => Err("No active paired device. Pair a device first.".to_string()),
    }
}

#[tauri::command]
fn set_auto_sync_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SyncStatusSummary, String> {
    state.sync.set_auto_sync(enabled)
}

// ============================================================================
// Desktop-Only LAN Sync Server Commands (Linux)
// ============================================================================

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn get_sync_server_info(state: State<'_, AppState>) -> Result<SyncServerInfo, String> {
    sync_transport::server::get_server_info(&state.sync)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn start_pairing_session(state: State<'_, AppState>) -> Result<PairingSessionInfo, String> {
    sync_transport::server::start_pairing_session(&state.sync)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn cancel_pairing_session(state: State<'_, AppState>) -> Result<(), String> {
    sync_transport::server::cancel_pairing_session(&state.sync)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn approve_pairing_request(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<SyncStatusSummary, String> {
    sync_transport::server::approve_pairing_request(&state.sync, &request_id)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn reject_pairing_request(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), String> {
    sync_transport::server::reject_pairing_request(&state.sync, &request_id)
}

// ============================================================================
// Preferences, Backup, System Info & Notifications
// ============================================================================

#[tauri::command]
fn update_preferences(
    app: AppHandle,
    state: State<'_, AppState>,
    preferences: AppPreferences,
) -> Result<(), String> {
    {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        guard
            .save_preferences(&preferences)
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        // Apply Linux XDG autostart setting
        let autolaunch = app.autolaunch();
        if preferences.launch_at_login {
            let _ = autolaunch.enable();
        } else {
            let _ = autolaunch.disable();
        }

        // Live-apply Desktop Sidebar geometry, side, auto-hide, pin, and enabled state
        let _ = windows::apply_sidebar_preferences(&app, &state.db);
    }

    let _ = app.emit("preferences-changed", &preferences);
    let _ = app.emit("notes-changed", ());
    Ok(())
}

#[tauri::command]
fn export_backup(state: State<'_, AppState>) -> Result<BackupSnapshot, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    guard.export_backup().map_err(|e| e.to_string())
}

#[tauri::command]
fn import_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    backup: BackupSnapshot,
) -> Result<(), String> {
    {
        let mut guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.import_backup(backup).map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        windows::restore_startup_windows(&app, &state.db);
        let _ = windows::apply_sidebar_preferences(&app, &state.db);
    }

    let _ = app.emit("notes-changed", ());
    emit_history_changed(&app, &state.db);
    state.sync.notify_local_change();
    Ok(())
}

#[tauri::command]
fn get_system_info(app: AppHandle, state: State<'_, AppState>) -> Result<SystemInfo, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        Ok(windows::collect_system_info(&app, guard.db_path_string()))
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Ok(mobile_platform::collect_mobile_system_info(
            guard.db_path_string(),
        ))
    }
}

#[tauri::command]
fn get_due_reminders(state: State<'_, AppState>) -> Result<Vec<DueReminder>, String> {
    let guard = state.db.lock().map_err(|e| e.to_string())?;
    reminders::collect_due_reminders(&guard, chrono::Local::now(), true)
}

#[tauri::command]
fn check_and_send_reminders(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<Vec<DueReminder>, String> {
    reminders::check_and_dispatch_reminders(&app, &state.db, force.unwrap_or(true))
}

#[tauri::command]
fn send_daily_reminder(app: AppHandle, state: State<'_, AppState>) -> Result<i64, String> {
    let due = reminders::check_and_dispatch_reminders(&app, &state.db, true)?;
    if !due.is_empty() {
        return Ok(due.len() as i64);
    }
    let (pending, enabled) = {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        let prefs = guard.get_preferences().map_err(|e| e.to_string())?;
        let period_key = recurrence::current_period_key("daily", prefs.weekly_reset_day);
        let pending = guard
            .count_pending_daily_tasks(&period_key)
            .map_err(|e| e.to_string())?;
        (pending, prefs.enable_notifications)
    };
    if enabled && pending > 0 {
        let body = format!(
            "You have {} incomplete daily {} remaining today.",
            pending,
            if pending == 1 { "task" } else { "tasks" }
        );
        let _ = app
            .notification()
            .builder()
            .title("Smart Sticky Notes")
            .body(body)
            .show();
    }
    Ok(pending)
}

// ============================================================================
// Desktop-Only Commands (Linux Multi-Window, KDE Wayland Sidebar, GTK Tray)
// ============================================================================

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn open_note_window(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
) -> Result<(), String> {
    let note = {
        let guard = state.db.lock().map_err(|e| e.to_string())?;
        guard.get_note(&note_id).map_err(|e| e.to_string())?
    };
    if let Some(n) = note {
        windows::open_note_window(&app, &state.db, &n)?;
    }
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn hide_note_window(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
) -> Result<(), String> {
    windows::hide_note_window(&app, &state.db, &note_id)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn show_all_note_windows(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    windows::show_all_note_windows(&app, &state.db)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn hide_all_note_windows(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    windows::hide_all_note_windows(&app, &state.db)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn toggle_note_always_on_top(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
) -> Result<bool, String> {
    let next = windows::toggle_note_always_on_top(&app, &state.db, &note_id)?;
    emit_history_changed(&app, &state.db);
    Ok(next)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn set_note_shaded(
    app: AppHandle,
    state: State<'_, AppState>,
    note_id: String,
    shaded: bool,
) -> Result<(), String> {
    windows::set_note_shaded(&app, &state.db, &note_id, shaded)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn open_sidebar_window(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    windows::open_sidebar_window(&app, &state.db)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn hide_sidebar_window(app: AppHandle) -> Result<(), String> {
    windows::hide_sidebar_window(&app);
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn toggle_sidebar_window(app: AppHandle, state: State<'_, AppState>) -> Result<String, String> {
    windows::toggle_sidebar_window(&app, &state.db)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn get_sidebar_visibility() -> String {
    windows::get_sidebar_visibility().as_str().to_string()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn get_sidebar_state(state: State<'_, AppState>) -> serde_json::Value {
    windows::get_sidebar_state_json(&state.db)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn set_sidebar_expanded(
    app: AppHandle,
    state: State<'_, AppState>,
    expanded: bool,
) -> Result<Option<SidebarGeometrySnapshot>, String> {
    windows::set_sidebar_expanded(&app, &state.db, expanded)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn reposition_sidebar_window(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    windows::reposition_sidebar_window(&app, &state.db, "manual_reposition")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn get_available_monitors(app: AppHandle) -> Vec<MonitorInfo> {
    windows::collect_monitors(&app)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn log_sidebar_event(event: String, detail: String) {
    eprintln!("[sidebar-hover] {} | {}", event, detail);
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn open_manager_window(app: AppHandle, tab: Option<String>) -> Result<(), String> {
    windows::open_manager_window(&app, tab)
}

// ============================================================================
// Application Entry Points (Desktop + Tauri 2 Android Mobile Entry Point)
// ============================================================================

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn run() {
    let database =
        Arc::new(Mutex::new(Database::open_default().expect("failed to open SQLite database")));
    let db_for_shortcut = Arc::clone(&database);
    let db_for_setup = Arc::clone(&database);

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if let Ok(mut guard) = db_for_shortcut.lock() {
                            if let Ok(created) = guard.create_note(CreateNoteInput {
                                title: "Quick Note".to_string(),
                                kind: "text".to_string(),
                                content: Some(String::new()),
                                recurrence: None,
                                color: Some("butter".to_string()),
                                pinned: Some(false),
                                always_on_top: None,
                                initial_tasks: None,
                            }) {
                                drop(guard);
                                let _ = windows::open_note_window(app, &db_for_shortcut, &created);
                                let _ = app.emit("notes-changed", ());
                                emit_history_changed(app, &db_for_shortcut);
                                if let Some(state) = app.try_state::<AppState>() {
                                    state.sync.notify_local_change();
                                }
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let handle = app.handle().clone();

            // Manage shared Database + Phase 2 LAN Sync Manager
            let sync_manager = SyncManager::new(Arc::clone(&db_for_setup), handle.clone());
            app.manage(AppState {
                db: Arc::clone(&db_for_setup),
                sync: Arc::clone(&sync_manager),
            });

            // 0. Log Wayland vs. X11 session diagnostics and Plasma Shell protocol policy
            linux_wm::log_session_environment();

            // 0b. Start authenticated Local Network (LAN) Synchronization Server + mDNS broadcaster
            sync_transport::server::start_lan_sync_server(Arc::clone(&sync_manager));

            // 1. Setup Linux system tray (independent lifecycle even when main window is hidden)
            let _ = tray::setup_system_tray(&handle, Arc::clone(&db_for_setup));

            // 2. Register global keyboard shortcut (Ctrl+Alt+N) to spawn a floating note
            let _ = handle.global_shortcut().register("Control+Alt+N");

            // 3. Honor startMinimized / --minimized flag for the Manager window ONLY;
            //    the Desktop Sidebar and saved Sticky Notes launch independently!
            let start_minimized_arg = std::env::args().any(|a| a == "--minimized");
            let prefs = db_for_setup
                .lock()
                .ok()
                .and_then(|g| g.get_preferences().ok())
                .unwrap_or_default();

            if let Some(main_win) = app.get_webview_window("main") {
                if start_minimized_arg || prefs.start_minimized {
                    let _ = main_win.hide();
                }

                // Closing the Manager window hides it to tray without closing notes or sidebar
                let main_clone = main_win.clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = main_clone.hide();
                    }
                });
            }

            // 4. Launch the discreet Desktop Edge Sidebar (if enabled)
            if prefs.sidebar_enabled {
                let _ = windows::open_sidebar_window(&handle, &db_for_setup);
            }

            // 5. Spawn all saved visible floating sticky notes directly on the Linux desktop
            windows::restore_startup_windows(&handle, &db_for_setup);

            // 6. Start automatic scheduled task reminder loop (weekday, monthly, and daily notifications)
            reminders::start_reminder_scheduler_loop(handle.clone(), Arc::clone(&db_for_setup));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            get_all_data,
            get_note,
            create_note,
            update_note,
            delete_note,
            create_task,
            update_task,
            delete_task,
            reorder_tasks,
            toggle_task_completion,
            get_history_status,
            undo_action,
            redo_action,
            get_sync_status,
            update_device_name,
            get_sync_peers,
            revoke_sync_peer,
            get_sync_history,
            get_sync_backups,
            restore_sync_backup,
            get_sync_conflicts,
            resolve_sync_conflict,
            discover_lan_peers,
            request_device_pairing,
            poll_pairing_status,
            preview_initial_sync,
            execute_initial_sync,
            cancel_initial_sync,
            trigger_sync_now,
            set_auto_sync_enabled,
            get_sync_server_info,
            start_pairing_session,
            cancel_pairing_session,
            approve_pairing_request,
            reject_pairing_request,
            open_note_window,
            hide_note_window,
            show_all_note_windows,
            hide_all_note_windows,
            toggle_note_always_on_top,
            set_note_shaded,
            open_sidebar_window,
            hide_sidebar_window,
            toggle_sidebar_window,
            get_sidebar_visibility,
            get_sidebar_state,
            set_sidebar_expanded,
            reposition_sidebar_window,
            get_available_monitors,
            log_sidebar_event,
            open_manager_window,
            update_preferences,
            export_backup,
            import_backup,
            get_system_info,
            get_due_reminders,
            check_and_send_reminders,
            send_daily_reminder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Smart Sticky Notes");
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let handle = app.handle().clone();
            // Store SQLite strictly inside the mobile application's private local data directory
            // (Android: /data/user/0/<package>/files/notes.db) so data survives restarts & updates.
            let app_data_dir = app
                .path()
                .app_local_data_dir()
                .expect("failed to resolve private mobile app data directory");
            let db_path = app_data_dir.join("notes.db");
            let database = Arc::new(Mutex::new(
                Database::open_at_path(db_path).expect("failed to open mobile SQLite database"),
            ));
            let sync_manager = SyncManager::new(Arc::clone(&database), handle);
            app.manage(AppState {
                db: Arc::clone(&database),
                sync: Arc::clone(&sync_manager),
            });

            // Start automatic background bidirectional sync & reminder scheduler loops on mobile
            sync_transport::start_mobile_auto_sync_loop(sync_manager);
            reminders::start_reminder_scheduler_loop(app.handle().clone(), Arc::clone(&database));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_platform_info,
            get_all_data,
            get_note,
            create_note,
            update_note,
            delete_note,
            create_task,
            update_task,
            delete_task,
            reorder_tasks,
            toggle_task_completion,
            get_history_status,
            undo_action,
            redo_action,
            get_sync_status,
            update_device_name,
            get_sync_peers,
            revoke_sync_peer,
            get_sync_history,
            get_sync_backups,
            restore_sync_backup,
            get_sync_conflicts,
            resolve_sync_conflict,
            discover_lan_peers,
            request_device_pairing,
            poll_pairing_status,
            preview_initial_sync,
            execute_initial_sync,
            cancel_initial_sync,
            trigger_sync_now,
            set_auto_sync_enabled,
            update_preferences,
            export_backup,
            import_backup,
            get_system_info,
            get_due_reminders,
            check_and_send_reminders,
            send_daily_reminder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Smart Sticky Notes mobile");
}

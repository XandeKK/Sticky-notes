use crate::models::{CompletionRecord, StickyNote, TaskItem};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub const SYNC_PROTOCOL_VERSION: i32 = 2;
pub const DEFAULT_SYNC_PORT: u16 = 45821;
pub const MDNS_SERVICE_TYPE: &str = "_smartstickynotes._tcp.local.";

/// Returns the canonical platform identifier persisted in `sync_device`.
pub fn current_platform_name() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    {
        "desktop"
    }
}

/// Default local-network synchronization role:
/// - Desktop (Linux) acts as the LAN sync server while running.
/// - Mobile (Android) acts as a LAN sync client connecting to the desktop.
pub fn default_device_role() -> &'static str {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        "client"
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        "server"
    }
}

pub fn default_device_name() -> String {
    #[cfg(target_os = "android")]
    {
        "Android Device".to_string()
    }
    #[cfg(not(target_os = "android"))]
    {
        std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("USER").map(|u| format!("{}-linux", u)))
            .unwrap_or_else(|_| "Linux Desktop".to_string())
    }
}

/// Per-entity synchronization metadata tracked in `sync_metadata`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncEntityMeta {
    pub entity_type: String, // "note" | "task" | "completion"
    pub entity_id: String,
    pub version: i64,
    #[serde(default)]
    pub last_synced_version: i64,
    pub origin_device_id: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub change_seq: i64,
}

/// Complete read-only user dataset snapshot exchanged during Initial Synchronization Preview & Execution.
/// Excludes device-specific window layout/preferences so app settings are never overwritten.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDatasetSnapshot {
    pub protocol_version: i32,
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub generated_at: String,
    pub latest_change_seq: i64,
    pub notes: Vec<StickyNote>,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
    pub metadata: Vec<SyncEntityMeta>,
}

/// The three user-selectable Initial Synchronization options.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InitialSyncStrategy {
    UseComputer,
    UsePhone,
    MergeBoth,
}

impl InitialSyncStrategy {
    pub fn as_str(&self) -> &'static str {
        match self {
            InitialSyncStrategy::UseComputer => "use_computer",
            InitialSyncStrategy::UsePhone => "use_phone",
            InitialSyncStrategy::MergeBoth => "merge_both",
        }
    }

    pub fn sync_type_label(&self) -> &'static str {
        match self {
            InitialSyncStrategy::UseComputer => "initial_use_computer",
            InitialSyncStrategy::UsePhone => "initial_use_phone",
            InitialSyncStrategy::MergeBoth => "initial_merge",
        }
    }
}

/// User-selected conflict resolution strategy for a conflicting note or checklist item.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolutionChoice {
    KeepComputer,
    KeepPhone,
    KeepBoth,
    ManualMerge,
}

/// Optional manual merge values supplied when `choice == ConflictResolutionChoice::ManualMerge`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualMergeFields {
    pub title: Option<String>,
    pub content: Option<String>,
    pub details: Option<String>,
    pub completed: Option<bool>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictResolutionInput {
    pub conflict_id: String,
    pub entity_type: String, // "note" | "task"
    pub entity_id: String,
    pub choice: ConflictResolutionChoice,
    pub manual: Option<ManualMergeFields>,
}

/// Structured conflict item displayed in the Initial Sync Wizard or Unresolved Conflicts panel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictItem {
    pub conflict_id: String,
    pub entity_type: String, // "note" | "task"
    pub entity_id: String,
    pub note_id: String,
    pub title: String,
    pub reason: String,
    pub conflict_kind: String, // "content_mismatch" | "task_edit_conflict" | "task_completion_conflict" | "delete_vs_edit"
    pub computer_version: i64,
    pub phone_version: i64,
    pub computer_updated_at: Option<String>,
    pub phone_updated_at: Option<String>,
    pub computer_deleted: bool,
    pub phone_deleted: bool,
    pub computer_preview: serde_json::Value,
    pub phone_preview: serde_json::Value,
}

/// Read-only preview returned BEFORE applying an initial synchronization choice.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialSyncPreview {
    pub strategy: InitialSyncStrategy,
    pub computer_device_name: String,
    pub phone_device_name: String,
    pub computer_notes_count: usize,
    pub computer_checklists_count: usize,
    pub computer_tasks_count: usize,
    pub computer_history_count: usize,
    pub phone_notes_count: usize,
    pub phone_checklists_count: usize,
    pub phone_tasks_count: usize,
    pub phone_history_count: usize,
    pub new_notes_to_transfer: usize,
    pub notes_to_update: usize,
    pub checklists_to_transfer: usize,
    pub tasks_to_transfer: usize,
    pub history_to_transfer: usize,
    pub records_added: usize,
    pub records_updated: usize,
    pub records_already_matching: usize,
    pub tombstone_affected_count: usize,
    pub conflicts: Vec<SyncConflictItem>,
    pub warnings: Vec<String>,
}

/// Concrete validated dataset ready to be atomically committed to both Computer and Phone.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedInitialDataset {
    pub strategy: InitialSyncStrategy,
    pub notes: Vec<StickyNote>,
    pub tasks: Vec<TaskItem>,
    pub completions: Vec<CompletionRecord>,
    pub metadata: Vec<SyncEntityMeta>,
    pub added_count: usize,
    pub updated_count: usize,
    pub deleted_count: usize,
    pub resolved_conflicts: usize,
}

/// Incremental change envelope exchanged after initial synchronization is complete.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChangeEnvelope {
    pub entity_type: String, // "note" | "task" | "completion"
    pub entity_id: String,
    pub version: i64,
    pub origin_device_id: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub change_seq: i64,
    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaSyncRequest {
    pub protocol_version: i32,
    pub sender_device_id: String,
    pub sender_device_name: String,
    pub last_received_remote_seq: i64,
    pub sender_latest_seq: i64,
    pub changes: Vec<SyncChangeEnvelope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaSyncResponse {
    pub protocol_version: i32,
    pub server_device_id: String,
    pub server_device_name: String,
    pub ack_client_seq: i64,
    pub server_latest_seq: i64,
    pub changes: Vec<SyncChangeEnvelope>,
    pub applied_added: usize,
    pub applied_updated: usize,
    pub applied_deleted: usize,
    pub conflicts_detected: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaApplyOutcome {
    pub added: usize,
    pub updated: usize,
    pub deleted: usize,
    pub conflicts: Vec<PersistedSyncConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSyncConflict {
    pub id: String,
    pub peer_device_id: String,
    pub entity_type: String,
    pub entity_id: String,
    pub title: String,
    pub local_json: String,
    pub remote_json: String,
    pub local_meta_json: String,
    pub remote_meta_json: String,
    pub detected_at: String,
    pub resolved_at: Option<String>,
    pub resolution: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPeerInfo {
    pub peer_device_id: String,
    pub peer_name: String,
    pub peer_platform: String,
    pub peer_role: String,
    pub peer_host: Option<String>,
    pub peer_port: Option<u16>,
    pub initial_sync_completed: bool,
    pub initial_sync_strategy: Option<String>,
    pub paired_at: String,
    pub revoked_at: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_sync_status: String,
    pub pending_changes: usize,
}

#[derive(Debug, Clone)]
pub struct StoredPeerCredentials {
    pub peer_device_id: String,
    pub peer_name: String,
    pub peer_platform: String,
    pub peer_role: String,
    pub peer_host: Option<String>,
    pub peer_port: Option<u16>,
    pub shared_secret_b64: String,
    pub auth_token_hash: String,
    pub auth_token_client: Option<String>,
    pub initial_sync_completed: bool,
    pub initial_sync_strategy: Option<String>,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHistoryEntry {
    pub id: String,
    pub started_at: String,
    pub completed_at: String,
    pub source_device_id: String,
    pub source_device_name: String,
    pub target_device_id: String,
    pub target_device_name: String,
    pub sync_type: String,
    pub added_count: usize,
    pub updated_count: usize,
    pub deleted_count: usize,
    pub resolved_conflicts: usize,
    pub status: String,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBackupInfo {
    pub id: String,
    pub file_path: String,
    pub reason: String,
    pub created_at: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingSessionInfo {
    pub session_id: String,
    pub pairing_code: String,
    pub host: String,
    pub port: u16,
    pub server_device_id: String,
    pub server_device_name: String,
    pub server_public_key_b64: String,
    pub qr_payload: String,
    pub qr_svg: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingRequest {
    pub request_id: String,
    pub client_device_id: String,
    pub client_device_name: String,
    pub client_platform: String,
    pub remote_ip: String,
    pub requested_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanPeer {
    pub device_id: String,
    pub device_name: String,
    pub host: String,
    pub port: u16,
    pub protocol_version: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerInfo {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub mdns_active: bool,
    pub active_pairing_session: Option<PairingSessionInfo>,
    pub pending_requests: Vec<PendingPairingRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusSummary {
    pub protocol_implemented: bool,
    pub state: String,
    pub state_label: String,
    pub connection_status: String,
    pub progress_message: Option<String>,
    pub last_error: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub role: String, // "server" | "client"
    pub paired_peer_id: Option<String>,
    pub paired_peer_name: Option<String>,
    pub paired_peer_host: Option<String>,
    pub paired_peer_port: Option<u16>,
    pub initial_sync_completed: bool,
    pub last_sync_at: Option<String>,
    pub tracked_entities: usize,
    pub tombstone_count: usize,
    pub latest_change_seq: i64,
    pub pending_changes: usize,
    pub conflict_count: usize,
    pub protocol_version: i32,
    pub server_host: Option<String>,
    pub server_port: Option<u16>,
    pub auto_sync_enabled: bool,
    pub peers: Vec<SyncPeerInfo>,
}

// ============================================================================
// Dataset Validation (Database Integrity & Safety — Section 7)
// ============================================================================

/// Validates incoming dataset schema compatibility, UUID uniqueness, and foreign-key integrity
/// BEFORE any database mutation occurs.
pub fn validate_dataset_snapshot(snapshot: &SyncDatasetSnapshot) -> Result<(), String> {
    if snapshot.protocol_version < 1 || snapshot.protocol_version > SYNC_PROTOCOL_VERSION {
        return Err(format!(
            "Incompatible sync protocol version: {} (expected 1..={}).",
            snapshot.protocol_version, SYNC_PROTOCOL_VERSION
        ));
    }
    if snapshot.device_id.trim().is_empty() {
        return Err("Incoming dataset is missing a valid device ID.".to_string());
    }

    let mut note_ids = HashSet::with_capacity(snapshot.notes.len());
    for note in &snapshot.notes {
        if note.id.trim().is_empty() {
            return Err("Invalid note record: empty UUID.".to_string());
        }
        if !note_ids.insert(note.id.as_str()) {
            return Err(format!("Duplicate note UUID detected: {}", note.id));
        }
        if note.kind != "text" && note.kind != "checklist" {
            return Err(format!(
                "Invalid note kind '{}' for note {}",
                note.kind, note.id
            ));
        }
        if let Some(ref rec) = note.recurrence {
            if !matches!(rec.as_str(), "daily" | "weekly" | "monthly") {
                return Err(format!(
                    "Invalid checklist recurrence '{}' for note {}",
                    rec, note.id
                ));
            }
        }
    }

    let mut task_ids = HashSet::with_capacity(snapshot.tasks.len());
    for task in &snapshot.tasks {
        if task.id.trim().is_empty() {
            return Err("Invalid checklist item: empty UUID.".to_string());
        }
        if !task_ids.insert(task.id.as_str()) {
            return Err(format!("Duplicate checklist item UUID detected: {}", task.id));
        }
        if !note_ids.contains(task.note_id.as_str()) {
            return Err(format!(
                "Orphaned checklist item '{}' references missing parent note '{}'.",
                task.id, task.note_id
            ));
        }
    }

    let mut completion_ids = HashSet::with_capacity(snapshot.completions.len());
    let mut task_period_pairs = HashSet::with_capacity(snapshot.completions.len());
    for cmp in &snapshot.completions {
        if cmp.id.trim().is_empty() {
            return Err("Invalid completion record: empty UUID.".to_string());
        }
        if !completion_ids.insert(cmp.id.as_str()) {
            return Err(format!("Duplicate completion UUID detected: {}", cmp.id));
        }
        if !note_ids.contains(cmp.note_id.as_str()) {
            return Err(format!(
                "Orphaned completion record '{}' references missing parent note '{}'.",
                cmp.id, cmp.note_id
            ));
        }
        if !matches!(cmp.recurrence.as_str(), "daily" | "weekly" | "monthly") {
            return Err(format!(
                "Invalid completion recurrence '{}' on record '{}'.",
                cmp.recurrence, cmp.id
            ));
        }
        if !task_period_pairs.insert((cmp.task_id.as_str(), cmp.period_key.as_str())) {
            return Err(format!(
                "Duplicate completion for task '{}' in period '{}'.",
                cmp.task_id, cmp.period_key
            ));
        }
    }

    Ok(())
}

// ============================================================================
// Content Equality Helpers (Ignore device-only window x/y/w/h/shaded/hidden)
// ============================================================================

pub fn notes_content_equal(a: &StickyNote, b: &StickyNote) -> bool {
    a.title == b.title
        && a.kind == b.kind
        && a.content == b.content
        && a.recurrence == b.recurrence
        && a.color == b.color
        && a.pinned == b.pinned
        && a.archived == b.archived
}

pub fn tasks_content_equal(a: &TaskItem, b: &TaskItem) -> bool {
    a.note_id == b.note_id
        && a.title == b.title
        && a.details == b.details
        && a.position == b.position
        && a.completed == b.completed
        && a.schedule_days == b.schedule_days
        && a.schedule_day_of_month == b.schedule_day_of_month
        && a.schedule_recurrence == b.schedule_recurrence
        && a.reminder_time == b.reminder_time
        && a.reminder_enabled == b.reminder_enabled
}

fn meta_map(snapshot: &SyncDatasetSnapshot, entity_type: &str) -> HashMap<String, SyncEntityMeta> {
    snapshot
        .metadata
        .iter()
        .filter(|m| m.entity_type == entity_type)
        .map(|m| (m.entity_id.clone(), m.clone()))
        .collect()
}

fn is_tombstone(meta: Option<&SyncEntityMeta>) -> bool {
    meta.and_then(|m| m.deleted_at.as_ref()).is_some()
}

fn note_preview_json(n: Option<&StickyNote>, meta: Option<&SyncEntityMeta>) -> serde_json::Value {
    match n {
        Some(note) => serde_json::json!({
            "id": note.id,
            "title": note.title,
            "kind": note.kind,
            "content": note.content,
            "recurrence": note.recurrence,
            "color": note.color,
            "pinned": note.pinned,
            "archived": note.archived,
            "updatedAt": note.updated_at,
            "deleted": false
        }),
        None => serde_json::json!({
            "deleted": true,
            "deletedAt": meta.and_then(|m| m.deleted_at.clone())
        }),
    }
}

fn task_preview_json(t: Option<&TaskItem>, meta: Option<&SyncEntityMeta>) -> serde_json::Value {
    match t {
        Some(task) => serde_json::json!({
            "id": task.id,
            "noteId": task.note_id,
            "title": task.title,
            "details": task.details,
            "position": task.position,
            "completed": task.completed,
            "scheduleDays": task.schedule_days,
            "scheduleDayOfMonth": task.schedule_day_of_month,
            "scheduleRecurrence": task.schedule_recurrence,
            "reminderTime": task.reminder_time,
            "reminderEnabled": task.reminder_enabled,
            "deleted": false
        }),
        None => serde_json::json!({
            "deleted": true,
            "deletedAt": meta.and_then(|m| m.deleted_at.clone())
        }),
    }
}

// ============================================================================
// Initial Sync Preview & Resolution Engine (Read-Only Preview + Atomic Plan)
// ============================================================================

/// Generates a detailed, read-only preview for any of the three Initial Sync options.
/// NEVER modifies either database.
pub fn compute_initial_sync_preview(
    computer: &SyncDatasetSnapshot,
    phone: &SyncDatasetSnapshot,
    strategy: InitialSyncStrategy,
) -> Result<InitialSyncPreview, String> {
    validate_dataset_snapshot(computer)?;
    validate_dataset_snapshot(phone)?;

    let comp_checklists = computer.notes.iter().filter(|n| n.kind == "checklist").count();
    let phone_checklists = phone.notes.iter().filter(|n| n.kind == "checklist").count();

    let mut preview = InitialSyncPreview {
        strategy,
        computer_device_name: computer.device_name.clone(),
        phone_device_name: phone.device_name.clone(),
        computer_notes_count: computer.notes.len(),
        computer_checklists_count: comp_checklists,
        computer_tasks_count: computer.tasks.len(),
        computer_history_count: computer.completions.len(),
        phone_notes_count: phone.notes.len(),
        phone_checklists_count: phone_checklists,
        phone_tasks_count: phone.tasks.len(),
        phone_history_count: phone.completions.len(),
        new_notes_to_transfer: 0,
        notes_to_update: 0,
        checklists_to_transfer: 0,
        tasks_to_transfer: 0,
        history_to_transfer: 0,
        records_added: 0,
        records_updated: 0,
        records_already_matching: 0,
        tombstone_affected_count: 0,
        conflicts: Vec::new(),
        warnings: Vec::new(),
    };

    match strategy {
        InitialSyncStrategy::UseComputer => {
            let phone_note_ids: HashSet<&str> = phone.notes.iter().map(|n| n.id.as_str()).collect();
            for n in &computer.notes {
                if phone_note_ids.contains(n.id.as_str()) {
                    preview.notes_to_update += 1;
                } else {
                    preview.new_notes_to_transfer += 1;
                }
            }
            preview.checklists_to_transfer = comp_checklists;
            preview.tasks_to_transfer = computer.tasks.len();
            preview.history_to_transfer = computer.completions.len();
            preview.records_added = preview.new_notes_to_transfer + computer.tasks.len() + computer.completions.len();
            preview.records_updated = preview.notes_to_update;
            preview.tombstone_affected_count = computer
                .metadata
                .iter()
                .filter(|m| m.deleted_at.is_some())
                .count();
            if !phone.notes.is_empty() {
                preview.warnings.push(format!(
                    "Replacing {} note(s) and {} checklist item(s) on {} with {} data. A recoverable pre-sync backup will be created automatically on both devices.",
                    phone.notes.len(),
                    phone.tasks.len(),
                    phone.device_name,
                    computer.device_name
                ));
            }
        }
        InitialSyncStrategy::UsePhone => {
            let comp_note_ids: HashSet<&str> = computer.notes.iter().map(|n| n.id.as_str()).collect();
            for n in &phone.notes {
                if comp_note_ids.contains(n.id.as_str()) {
                    preview.notes_to_update += 1;
                } else {
                    preview.new_notes_to_transfer += 1;
                }
            }
            preview.checklists_to_transfer = phone_checklists;
            preview.tasks_to_transfer = phone.tasks.len();
            preview.history_to_transfer = phone.completions.len();
            preview.records_added = preview.new_notes_to_transfer + phone.tasks.len() + phone.completions.len();
            preview.records_updated = preview.notes_to_update;
            preview.tombstone_affected_count = phone
                .metadata
                .iter()
                .filter(|m| m.deleted_at.is_some())
                .count();
            if !computer.notes.is_empty() {
                preview.warnings.push(format!(
                    "Replacing {} note(s) and {} checklist item(s) on {} with {} data. A recoverable pre-sync backup will be created automatically on both devices.",
                    computer.notes.len(),
                    computer.tasks.len(),
                    computer.device_name,
                    phone.device_name
                ));
            }
        }
        InitialSyncStrategy::MergeBoth => {
            analyze_merge(computer, phone, &mut preview);
        }
    }

    Ok(preview)
}

fn analyze_merge(
    computer: &SyncDatasetSnapshot,
    phone: &SyncDatasetSnapshot,
    preview: &mut InitialSyncPreview,
) {
    let comp_notes: HashMap<&str, &StickyNote> =
        computer.notes.iter().map(|n| (n.id.as_str(), n)).collect();
    let phone_notes: HashMap<&str, &StickyNote> =
        phone.notes.iter().map(|n| (n.id.as_str(), n)).collect();
    let comp_note_meta = meta_map(computer, "note");
    let phone_note_meta = meta_map(phone, "note");

    let mut all_note_ids: Vec<String> = comp_notes
        .keys()
        .chain(phone_notes.keys())
        .map(|s| (*s).to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    all_note_ids.sort();

    for id in &all_note_ids {
        let cn = comp_notes.get(id.as_str()).copied();
        let pn = phone_notes.get(id.as_str()).copied();
        let cm = comp_note_meta.get(id);
        let pm = phone_note_meta.get(id);

        match (cn, pn) {
            (Some(c), None) => {
                if is_tombstone(pm) {
                    preview.tombstone_affected_count += 1;
                    let deleted_at = pm.and_then(|m| m.deleted_at.as_deref()).unwrap_or("");
                    if c.updated_at.as_str() > deleted_at {
                        // Computer edited after phone deleted -> conflict (never silently lose!)
                        preview.conflicts.push(SyncConflictItem {
                            conflict_id: format!("conflict-note-{}", id),
                            entity_type: "note".to_string(),
                            entity_id: id.clone(),
                            note_id: id.clone(),
                            title: c.title.clone(),
                            reason: "Deleted on phone, but modified on computer".to_string(),
                            conflict_kind: "delete_vs_edit".to_string(),
                            computer_version: cm.map(|m| m.version).unwrap_or(1),
                            phone_version: pm.map(|m| m.version).unwrap_or(1),
                            computer_updated_at: Some(c.updated_at.clone()),
                            phone_updated_at: pm.and_then(|m| m.deleted_at.clone()),
                            computer_deleted: false,
                            phone_deleted: true,
                            computer_preview: note_preview_json(Some(c), cm),
                            phone_preview: note_preview_json(None, pm),
                        });
                    }
                } else {
                    preview.new_notes_to_transfer += 1;
                    preview.records_added += 1;
                    if c.kind == "checklist" {
                        preview.checklists_to_transfer += 1;
                    }
                }
            }
            (None, Some(p)) => {
                if is_tombstone(cm) {
                    preview.tombstone_affected_count += 1;
                    let deleted_at = cm.and_then(|m| m.deleted_at.as_deref()).unwrap_or("");
                    if p.updated_at.as_str() > deleted_at {
                        preview.conflicts.push(SyncConflictItem {
                            conflict_id: format!("conflict-note-{}", id),
                            entity_type: "note".to_string(),
                            entity_id: id.clone(),
                            note_id: id.clone(),
                            title: p.title.clone(),
                            reason: "Deleted on computer, but modified on phone".to_string(),
                            conflict_kind: "delete_vs_edit".to_string(),
                            computer_version: cm.map(|m| m.version).unwrap_or(1),
                            phone_version: pm.map(|m| m.version).unwrap_or(1),
                            computer_updated_at: cm.and_then(|m| m.deleted_at.clone()),
                            phone_updated_at: Some(p.updated_at.clone()),
                            computer_deleted: true,
                            phone_deleted: false,
                            computer_preview: note_preview_json(None, cm),
                            phone_preview: note_preview_json(Some(p), pm),
                        });
                    }
                } else {
                    preview.new_notes_to_transfer += 1;
                    preview.records_added += 1;
                    if p.kind == "checklist" {
                        preview.checklists_to_transfer += 1;
                    }
                }
            }
            (Some(c), Some(p)) => {
                if notes_content_equal(c, p) {
                    preview.records_already_matching += 1;
                } else {
                    // Same UUID, different content across both devices before initial sync ->
                    // NEVER silently overwrite based on timestamp alone! Flag conflict.
                    preview.conflicts.push(SyncConflictItem {
                        conflict_id: format!("conflict-note-{}", id),
                        entity_type: "note".to_string(),
                        entity_id: id.clone(),
                        note_id: id.clone(),
                        title: if !c.title.is_empty() {
                            c.title.clone()
                        } else {
                            p.title.clone()
                        },
                        reason: "Same note modified independently on both devices".to_string(),
                        conflict_kind: "content_mismatch".to_string(),
                        computer_version: cm.map(|m| m.version).unwrap_or(1),
                        phone_version: pm.map(|m| m.version).unwrap_or(1),
                        computer_updated_at: Some(c.updated_at.clone()),
                        phone_updated_at: Some(p.updated_at.clone()),
                        computer_deleted: false,
                        phone_deleted: false,
                        computer_preview: note_preview_json(Some(c), cm),
                        phone_preview: note_preview_json(Some(p), pm),
                    });
                }
            }
            (None, None) => {}
        }
    }

    // Analyze tasks (checklist items)
    let comp_tasks: HashMap<&str, &TaskItem> =
        computer.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let phone_tasks: HashMap<&str, &TaskItem> =
        phone.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let comp_task_meta = meta_map(computer, "task");
    let phone_task_meta = meta_map(phone, "task");

    let mut all_task_ids: Vec<String> = comp_tasks
        .keys()
        .chain(phone_tasks.keys())
        .map(|s| (*s).to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    all_task_ids.sort();

    for id in &all_task_ids {
        let ct = comp_tasks.get(id.as_str()).copied();
        let pt = phone_tasks.get(id.as_str()).copied();
        let cm = comp_task_meta.get(id);
        let pm = phone_task_meta.get(id);

        match (ct, pt) {
            (Some(c), None) => {
                if is_tombstone(pm) {
                    preview.tombstone_affected_count += 1;
                } else {
                    preview.tasks_to_transfer += 1;
                    preview.records_added += 1;
                }
            }
            (None, Some(p)) => {
                if is_tombstone(cm) {
                    preview.tombstone_affected_count += 1;
                } else {
                    preview.tasks_to_transfer += 1;
                    preview.records_added += 1;
                }
            }
            (Some(c), Some(p)) => {
                if tasks_content_equal(c, p) {
                    preview.records_already_matching += 1;
                } else if c.title == p.title
                    && c.details == p.details
                    && c.completed == p.completed
                    && c.schedule_days == p.schedule_days
                    && c.schedule_day_of_month == p.schedule_day_of_month
                    && c.schedule_recurrence == p.schedule_recurrence
                    && c.reminder_time == p.reminder_time
                    && c.reminder_enabled == p.reminder_enabled
                {
                    // Only position differs -> safe deterministic order update
                    preview.records_updated += 1;
                } else {
                    let kind = if c.completed != p.completed
                        && c.title == p.title
                        && c.details == p.details
                        && c.schedule_days == p.schedule_days
                        && c.schedule_day_of_month == p.schedule_day_of_month
                    {
                        "task_completion_conflict"
                    } else {
                        "task_edit_conflict"
                    };
                    let reason = if kind == "task_completion_conflict" {
                        "Item completed on one device and unchecked on the other"
                    } else {
                        "Checklist item edited independently on both devices"
                    };
                    preview.conflicts.push(SyncConflictItem {
                        conflict_id: format!("conflict-task-{}", id),
                        entity_type: "task".to_string(),
                        entity_id: id.clone(),
                        note_id: c.note_id.clone(),
                        title: c.title.clone(),
                        reason: reason.to_string(),
                        conflict_kind: kind.to_string(),
                        computer_version: cm.map(|m| m.version).unwrap_or(1),
                        phone_version: pm.map(|m| m.version).unwrap_or(1),
                        computer_updated_at: cm.map(|m| m.updated_at.clone()),
                        phone_updated_at: pm.map(|m| m.updated_at.clone()),
                        computer_deleted: false,
                        phone_deleted: false,
                        computer_preview: task_preview_json(Some(c), cm),
                        phone_preview: task_preview_json(Some(p), pm),
                    });
                }
            }
            (None, None) => {}
        }
    }

    // Analyze recurring completion history (union by (task_id, period_key), respecting tombstones)
    let comp_cmp_keys: HashSet<(&str, &str)> = computer
        .completions
        .iter()
        .map(|c| (c.task_id.as_str(), c.period_key.as_str()))
        .collect();
    let phone_cmp_keys: HashSet<(&str, &str)> = phone
        .completions
        .iter()
        .map(|c| (c.task_id.as_str(), c.period_key.as_str()))
        .collect();
    let comp_cmp_meta = meta_map(computer, "completion");
    let phone_cmp_meta = meta_map(phone, "completion");

    for c in &computer.completions {
        if !phone_cmp_keys.contains(&(c.task_id.as_str(), c.period_key.as_str())) {
            if is_tombstone(phone_cmp_meta.get(&c.id)) {
                preview.tombstone_affected_count += 1;
            } else {
                preview.history_to_transfer += 1;
                preview.records_added += 1;
            }
        } else {
            preview.records_already_matching += 1;
        }
    }
    for p in &phone.completions {
        if !comp_cmp_keys.contains(&(p.task_id.as_str(), p.period_key.as_str())) {
            if is_tombstone(comp_cmp_meta.get(&p.id)) {
                preview.tombstone_affected_count += 1;
            } else {
                preview.history_to_transfer += 1;
                preview.records_added += 1;
            }
        }
    }
}

/// Produces the validated, conflict-resolved dataset to atomically commit on BOTH devices
/// for the chosen Initial Synchronization option.
pub fn resolve_initial_sync_dataset(
    computer: &SyncDatasetSnapshot,
    phone: &SyncDatasetSnapshot,
    strategy: InitialSyncStrategy,
    resolutions: &[ConflictResolutionInput],
    executor_device_id: &str,
) -> Result<ResolvedInitialDataset, String> {
    validate_dataset_snapshot(computer)?;
    validate_dataset_snapshot(phone)?;

    let now = Utc::now().to_rfc3339();

    match strategy {
        InitialSyncStrategy::UseComputer => {
            let mut seq = 1i64;
            let mut meta = Vec::new();
            for n in &computer.notes {
                let ver = find_version(&computer.metadata, "note", &n.id);
                meta.push(SyncEntityMeta {
                    entity_type: "note".to_string(),
                    entity_id: n.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: computer.device_id.clone(),
                    updated_at: n.updated_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            for t in &computer.tasks {
                let ver = find_version(&computer.metadata, "task", &t.id);
                meta.push(SyncEntityMeta {
                    entity_type: "task".to_string(),
                    entity_id: t.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: computer.device_id.clone(),
                    updated_at: t.created_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            for c in &computer.completions {
                let ver = find_version(&computer.metadata, "completion", &c.id);
                meta.push(SyncEntityMeta {
                    entity_type: "completion".to_string(),
                    entity_id: c.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: computer.device_id.clone(),
                    updated_at: c.completed_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            // Preserve computer tombstones
            for tm in computer.metadata.iter().filter(|m| m.deleted_at.is_some()) {
                meta.push(SyncEntityMeta {
                    entity_type: tm.entity_type.clone(),
                    entity_id: tm.entity_id.clone(),
                    version: tm.version,
                    last_synced_version: tm.version,
                    origin_device_id: tm.origin_device_id.clone(),
                    updated_at: tm.updated_at.clone(),
                    deleted_at: tm.deleted_at.clone(),
                    change_seq: seq,
                });
                seq += 1;
            }

            Ok(ResolvedInitialDataset {
                strategy,
                notes: computer.notes.clone(),
                tasks: computer.tasks.clone(),
                completions: computer.completions.clone(),
                metadata: meta,
                added_count: computer.notes.len() + computer.tasks.len() + computer.completions.len(),
                updated_count: 0,
                deleted_count: phone.notes.len(),
                resolved_conflicts: 0,
            })
        }
        InitialSyncStrategy::UsePhone => {
            let mut seq = 1i64;
            let mut meta = Vec::new();
            for n in &phone.notes {
                let ver = find_version(&phone.metadata, "note", &n.id);
                meta.push(SyncEntityMeta {
                    entity_type: "note".to_string(),
                    entity_id: n.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: phone.device_id.clone(),
                    updated_at: n.updated_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            for t in &phone.tasks {
                let ver = find_version(&phone.metadata, "task", &t.id);
                meta.push(SyncEntityMeta {
                    entity_type: "task".to_string(),
                    entity_id: t.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: phone.device_id.clone(),
                    updated_at: t.created_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            for c in &phone.completions {
                let ver = find_version(&phone.metadata, "completion", &c.id);
                meta.push(SyncEntityMeta {
                    entity_type: "completion".to_string(),
                    entity_id: c.id.clone(),
                    version: ver,
                    last_synced_version: ver,
                    origin_device_id: phone.device_id.clone(),
                    updated_at: c.completed_at.clone(),
                    deleted_at: None,
                    change_seq: seq,
                });
                seq += 1;
            }
            for tm in phone.metadata.iter().filter(|m| m.deleted_at.is_some()) {
                meta.push(SyncEntityMeta {
                    entity_type: tm.entity_type.clone(),
                    entity_id: tm.entity_id.clone(),
                    version: tm.version,
                    last_synced_version: tm.version,
                    origin_device_id: tm.origin_device_id.clone(),
                    updated_at: tm.updated_at.clone(),
                    deleted_at: tm.deleted_at.clone(),
                    change_seq: seq,
                });
                seq += 1;
            }

            Ok(ResolvedInitialDataset {
                strategy,
                notes: phone.notes.clone(),
                tasks: phone.tasks.clone(),
                completions: phone.completions.clone(),
                metadata: meta,
                added_count: phone.notes.len() + phone.tasks.len() + phone.completions.len(),
                updated_count: 0,
                deleted_count: computer.notes.len(),
                resolved_conflicts: 0,
            })
        }
        InitialSyncStrategy::MergeBoth => {
            let preview = compute_initial_sync_preview(computer, phone, strategy)?;
            let res_map: HashMap<(&str, &str), &ConflictResolutionInput> = resolutions
                .iter()
                .map(|r| ((r.entity_type.as_str(), r.entity_id.as_str()), r))
                .collect();

            // Require an explicit resolution for every detected conflict — never silently overwrite!
            for conflict in &preview.conflicts {
                if !res_map.contains_key(&(conflict.entity_type.as_str(), conflict.entity_id.as_str()))
                {
                    return Err(format!(
                        "Conflict on '{}' ({}) requires explicit user resolution before synchronizing.",
                        conflict.title, conflict.entity_id
                    ));
                }
            }

            let comp_notes: HashMap<&str, &StickyNote> =
                computer.notes.iter().map(|n| (n.id.as_str(), n)).collect();
            let phone_notes: HashMap<&str, &StickyNote> =
                phone.notes.iter().map(|n| (n.id.as_str(), n)).collect();
            let comp_note_meta = meta_map(computer, "note");
            let phone_note_meta = meta_map(phone, "note");

            let mut merged_notes: Vec<StickyNote> = Vec::new();
            let mut merged_tasks: Vec<TaskItem> = Vec::new();
            let mut merged_completions: Vec<CompletionRecord> = Vec::new();
            let mut merged_meta: Vec<SyncEntityMeta> = Vec::new();
            let mut seq = 1i64;
            let mut added_count = 0usize;
            let mut updated_count = 0usize;
            let mut deleted_count = 0usize;
            let mut resolved_conflicts = 0usize;

            // Keep track of notes that survived into the merged set
            let mut surviving_note_ids: HashSet<String> = HashSet::new();

            let mut all_note_ids: Vec<String> = comp_notes
                .keys()
                .chain(phone_notes.keys())
                .map(|s| (*s).to_string())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            all_note_ids.sort();

            for id in &all_note_ids {
                let cn = comp_notes.get(id.as_str()).copied();
                let pn = phone_notes.get(id.as_str()).copied();
                let cm = comp_note_meta.get(id);
                let pm = phone_note_meta.get(id);
                let next_ver = cm.map(|m| m.version).unwrap_or(0).max(pm.map(|m| m.version).unwrap_or(0)) + 1;

                match (cn, pn) {
                    (Some(c), None) => {
                        if let Some(res) = res_map.get(&("note", id.as_str())) {
                            resolved_conflicts += 1;
                            match res.choice {
                                ConflictResolutionChoice::KeepPhone => {
                                    // Phone deleted it -> keep deletion tombstone
                                    deleted_count += 1;
                                    merged_meta.push(tombstone_meta("note", id, next_ver, &phone.device_id, &now, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepComputer | ConflictResolutionChoice::KeepBoth => {
                                    surviving_note_ids.insert(c.id.clone());
                                    merged_notes.push(c.clone());
                                    merged_meta.push(live_meta("note", &c.id, next_ver, &computer.device_id, &c.updated_at, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::ManualMerge => {
                                    let mut n = c.clone();
                                    apply_manual_note(&mut n, res.manual.as_ref(), &now);
                                    surviving_note_ids.insert(n.id.clone());
                                    merged_notes.push(n.clone());
                                    merged_meta.push(live_meta("note", &n.id, next_ver, executor_device_id, &n.updated_at, seq));
                                    seq += 1;
                                }
                            }
                        } else if is_tombstone(pm) {
                            deleted_count += 1;
                            merged_meta.push(tombstone_meta("note", id, next_ver, &phone.device_id, &now, seq));
                            seq += 1;
                        } else {
                            added_count += 1;
                            surviving_note_ids.insert(c.id.clone());
                            merged_notes.push(c.clone());
                            let v = cm.map(|m| m.version).unwrap_or(1);
                            merged_meta.push(live_meta("note", &c.id, v, &computer.device_id, &c.updated_at, seq));
                            seq += 1;
                        }
                    }
                    (None, Some(p)) => {
                        if let Some(res) = res_map.get(&("note", id.as_str())) {
                            resolved_conflicts += 1;
                            match res.choice {
                                ConflictResolutionChoice::KeepComputer => {
                                    deleted_count += 1;
                                    merged_meta.push(tombstone_meta("note", id, next_ver, &computer.device_id, &now, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepPhone | ConflictResolutionChoice::KeepBoth => {
                                    surviving_note_ids.insert(p.id.clone());
                                    merged_notes.push(p.clone());
                                    merged_meta.push(live_meta("note", &p.id, next_ver, &phone.device_id, &p.updated_at, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::ManualMerge => {
                                    let mut n = p.clone();
                                    apply_manual_note(&mut n, res.manual.as_ref(), &now);
                                    surviving_note_ids.insert(n.id.clone());
                                    merged_notes.push(n.clone());
                                    merged_meta.push(live_meta("note", &n.id, next_ver, executor_device_id, &n.updated_at, seq));
                                    seq += 1;
                                }
                            }
                        } else if is_tombstone(cm) {
                            deleted_count += 1;
                            merged_meta.push(tombstone_meta("note", id, next_ver, &computer.device_id, &now, seq));
                            seq += 1;
                        } else {
                            added_count += 1;
                            surviving_note_ids.insert(p.id.clone());
                            merged_notes.push(p.clone());
                            let v = pm.map(|m| m.version).unwrap_or(1);
                            merged_meta.push(live_meta("note", &p.id, v, &phone.device_id, &p.updated_at, seq));
                            seq += 1;
                        }
                    }
                    (Some(c), Some(p)) => {
                        if notes_content_equal(c, p) {
                            surviving_note_ids.insert(c.id.clone());
                            merged_notes.push(c.clone());
                            let v = cm.map(|m| m.version).unwrap_or(1).max(pm.map(|m| m.version).unwrap_or(1));
                            merged_meta.push(live_meta("note", &c.id, v, &computer.device_id, &c.updated_at, seq));
                            seq += 1;
                        } else {
                            let res = res_map
                                .get(&("note", id.as_str()))
                                .ok_or_else(|| format!("Missing conflict resolution for note {}", id))?;
                            resolved_conflicts += 1;
                            updated_count += 1;

                            match res.choice {
                                ConflictResolutionChoice::KeepComputer => {
                                    surviving_note_ids.insert(c.id.clone());
                                    merged_notes.push(c.clone());
                                    merged_meta.push(live_meta("note", &c.id, next_ver, &computer.device_id, &c.updated_at, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepPhone => {
                                    // Keep computer desktop geometry while taking phone's content
                                    let mut chosen = p.clone();
                                    chosen.x = c.x;
                                    chosen.y = c.y;
                                    chosen.width = c.width;
                                    chosen.height = c.height;
                                    surviving_note_ids.insert(chosen.id.clone());
                                    merged_notes.push(chosen.clone());
                                    merged_meta.push(live_meta("note", &chosen.id, next_ver, &phone.device_id, &chosen.updated_at, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepBoth => {
                                    // Preserve computer version under original UUID and duplicate phone version with a brand-new UUID
                                    surviving_note_ids.insert(c.id.clone());
                                    merged_notes.push(c.clone());
                                    merged_meta.push(live_meta("note", &c.id, next_ver, &computer.device_id, &c.updated_at, seq));
                                    seq += 1;

                                    let mut copy = p.clone();
                                    copy.id = format!("note-{}", Uuid::new_v4().simple());
                                    copy.title = format!("{} (Phone copy)", p.title);
                                    copy.updated_at = now.clone();
                                    added_count += 1;
                                    surviving_note_ids.insert(copy.id.clone());
                                    merged_notes.push(copy.clone());
                                    merged_meta.push(live_meta("note", &copy.id, 1, executor_device_id, &copy.updated_at, seq));
                                    seq += 1;

                                    // Also clone phone tasks belonging to this duplicated checklist with new UUIDs
                                    if copy.kind == "checklist" {
                                        for pt in phone.tasks.iter().filter(|t| t.note_id == p.id) {
                                            let mut task_copy = pt.clone();
                                            task_copy.id = format!("task-{}", Uuid::new_v4().simple());
                                            task_copy.note_id = copy.id.clone();
                                            added_count += 1;
                                            merged_tasks.push(task_copy.clone());
                                            merged_meta.push(live_meta("task", &task_copy.id, 1, executor_device_id, &now, seq));
                                            seq += 1;
                                        }
                                    }
                                }
                                ConflictResolutionChoice::ManualMerge => {
                                    let mut merged = c.clone();
                                    apply_manual_note(&mut merged, res.manual.as_ref(), &now);
                                    surviving_note_ids.insert(merged.id.clone());
                                    merged_notes.push(merged.clone());
                                    merged_meta.push(live_meta("note", &merged.id, next_ver, executor_device_id, &merged.updated_at, seq));
                                    seq += 1;
                                }
                            }
                        }
                    }
                    (None, None) => {}
                }
            }

            // Merge checklist items (tasks) for all surviving notes
            let comp_tasks: HashMap<&str, &TaskItem> =
                computer.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
            let phone_tasks: HashMap<&str, &TaskItem> =
                phone.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
            let comp_task_meta = meta_map(computer, "task");
            let phone_task_meta = meta_map(phone, "task");

            let mut all_task_ids: Vec<String> = comp_tasks
                .keys()
                .chain(phone_tasks.keys())
                .map(|s| (*s).to_string())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            all_task_ids.sort();

            for id in &all_task_ids {
                let ct = comp_tasks.get(id.as_str()).copied();
                let pt = phone_tasks.get(id.as_str()).copied();
                let cm = comp_task_meta.get(id);
                let pm = phone_task_meta.get(id);
                let next_ver = cm.map(|m| m.version).unwrap_or(0).max(pm.map(|m| m.version).unwrap_or(0)) + 1;

                match (ct, pt) {
                    (Some(c), None) => {
                        if !surviving_note_ids.contains(&c.note_id) || is_tombstone(pm) {
                            deleted_count += 1;
                            merged_meta.push(tombstone_meta("task", id, next_ver, &phone.device_id, &now, seq));
                            seq += 1;
                        } else {
                            added_count += 1;
                            merged_tasks.push(c.clone());
                            let v = cm.map(|m| m.version).unwrap_or(1);
                            merged_meta.push(live_meta("task", &c.id, v, &computer.device_id, &c.created_at, seq));
                            seq += 1;
                        }
                    }
                    (None, Some(p)) => {
                        if !surviving_note_ids.contains(&p.note_id) || is_tombstone(cm) {
                            deleted_count += 1;
                            merged_meta.push(tombstone_meta("task", id, next_ver, &computer.device_id, &now, seq));
                            seq += 1;
                        } else {
                            added_count += 1;
                            merged_tasks.push(p.clone());
                            let v = pm.map(|m| m.version).unwrap_or(1);
                            merged_meta.push(live_meta("task", &p.id, v, &phone.device_id, &p.created_at, seq));
                            seq += 1;
                        }
                    }
                    (Some(c), Some(p)) => {
                        if !surviving_note_ids.contains(&c.note_id) {
                            continue;
                        }
                        if tasks_content_equal(c, p) {
                            merged_tasks.push(c.clone());
                            let v = cm.map(|m| m.version).unwrap_or(1).max(pm.map(|m| m.version).unwrap_or(1));
                            merged_meta.push(live_meta("task", &c.id, v, &computer.device_id, &c.created_at, seq));
                            seq += 1;
                        } else if c.title == p.title
                            && c.details == p.details
                            && c.completed == p.completed
                            && c.schedule_days == p.schedule_days
                            && c.schedule_day_of_month == p.schedule_day_of_month
                            && c.schedule_recurrence == p.schedule_recurrence
                            && c.reminder_time == p.reminder_time
                            && c.reminder_enabled == p.reminder_enabled
                        {
                            updated_count += 1;
                            merged_tasks.push(c.clone());
                            merged_meta.push(live_meta("task", &c.id, next_ver, &computer.device_id, &now, seq));
                            seq += 1;
                        } else {
                            let res = res_map
                                .get(&("task", id.as_str()))
                                .ok_or_else(|| format!("Missing conflict resolution for task {}", id))?;
                            resolved_conflicts += 1;
                            updated_count += 1;

                            match res.choice {
                                ConflictResolutionChoice::KeepComputer => {
                                    merged_tasks.push(c.clone());
                                    merged_meta.push(live_meta("task", &c.id, next_ver, &computer.device_id, &now, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepPhone => {
                                    merged_tasks.push(p.clone());
                                    merged_meta.push(live_meta("task", &p.id, next_ver, &phone.device_id, &now, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::KeepBoth => {
                                    merged_tasks.push(c.clone());
                                    merged_meta.push(live_meta("task", &c.id, next_ver, &computer.device_id, &now, seq));
                                    seq += 1;

                                    let mut copy = p.clone();
                                    copy.id = format!("task-{}", Uuid::new_v4().simple());
                                    copy.title = format!("{} (Phone)", p.title);
                                    copy.position = c.position + 1;
                                    added_count += 1;
                                    merged_tasks.push(copy.clone());
                                    merged_meta.push(live_meta("task", &copy.id, 1, executor_device_id, &now, seq));
                                    seq += 1;
                                }
                                ConflictResolutionChoice::ManualMerge => {
                                    let mut merged = c.clone();
                                    if let Some(m) = res.manual.as_ref() {
                                        if let Some(ref title) = m.title {
                                            if !title.trim().is_empty() {
                                                merged.title = title.trim().to_string();
                                            }
                                        }
                                        if let Some(ref details) = m.details {
                                            merged.details = details.trim().to_string();
                                        }
                                        if let Some(done) = m.completed {
                                            merged.completed = done;
                                        }
                                    }
                                    merged_tasks.push(merged.clone());
                                    merged_meta.push(live_meta("task", &merged.id, next_ver, executor_device_id, &now, seq));
                                    seq += 1;
                                }
                            }
                        }
                    }
                    (None, None) => {}
                }
            }

            // Normalize per-note task positions cleanly while preserving relative order
            let mut by_note: HashMap<String, Vec<usize>> = HashMap::new();
            for (idx, t) in merged_tasks.iter().enumerate() {
                by_note.entry(t.note_id.clone()).or_default().push(idx);
            }
            for indices in by_note.values() {
                let mut sorted = indices.clone();
                sorted.sort_by(|&a, &b| {
                    merged_tasks[a]
                        .position
                        .cmp(&merged_tasks[b].position)
                        .then_with(|| merged_tasks[a].created_at.cmp(&merged_tasks[b].created_at))
                });
                for (pos, idx) in sorted.into_iter().enumerate() {
                    merged_tasks[idx].position = pos as i32;
                }
            }

            // Merge recurring checklist completion history (deduplicated by (task_id, period_key))
            let comp_cmp_meta = meta_map(computer, "completion");
            let phone_cmp_meta = meta_map(phone, "completion");
            let mut seen_pair: HashSet<(String, String)> = HashSet::new();

            for c in &computer.completions {
                if !surviving_note_ids.contains(&c.note_id) || is_tombstone(phone_cmp_meta.get(&c.id)) {
                    continue;
                }
                if seen_pair.insert((c.task_id.clone(), c.period_key.clone())) {
                    merged_completions.push(c.clone());
                    let v = comp_cmp_meta.get(&c.id).map(|m| m.version).unwrap_or(1);
                    merged_meta.push(live_meta("completion", &c.id, v, &computer.device_id, &c.completed_at, seq));
                    seq += 1;
                }
            }
            for p in &phone.completions {
                if !surviving_note_ids.contains(&p.note_id) || is_tombstone(comp_cmp_meta.get(&p.id)) {
                    continue;
                }
                if seen_pair.insert((p.task_id.clone(), p.period_key.clone())) {
                    added_count += 1;
                    merged_completions.push(p.clone());
                    let v = phone_cmp_meta.get(&p.id).map(|m| m.version).unwrap_or(1);
                    merged_meta.push(live_meta("completion", &p.id, v, &phone.device_id, &p.completed_at, seq));
                    seq += 1;
                }
            }

            // Carry forward mutually agreed tombstones so deleted entities stay deleted
            let existing_meta_keys: HashSet<(String, String)> = merged_meta
                .iter()
                .map(|m| (m.entity_type.clone(), m.entity_id.clone()))
                .collect();
            for tm in computer
                .metadata
                .iter()
                .chain(phone.metadata.iter())
                .filter(|m| m.deleted_at.is_some())
            {
                if !existing_meta_keys.contains(&(tm.entity_type.clone(), tm.entity_id.clone())) {
                    merged_meta.push(SyncEntityMeta {
                        entity_type: tm.entity_type.clone(),
                        entity_id: tm.entity_id.clone(),
                        version: tm.version,
                        last_synced_version: tm.version,
                        origin_device_id: tm.origin_device_id.clone(),
                        updated_at: tm.updated_at.clone(),
                        deleted_at: tm.deleted_at.clone(),
                        change_seq: seq,
                    });
                    seq += 1;
                }
            }

            Ok(ResolvedInitialDataset {
                strategy,
                notes: merged_notes,
                tasks: merged_tasks,
                completions: merged_completions,
                metadata: merged_meta,
                added_count,
                updated_count,
                deleted_count,
                resolved_conflicts,
            })
        }
    }
}

fn find_version(meta: &[SyncEntityMeta], entity_type: &str, entity_id: &str) -> i64 {
    meta.iter()
        .find(|m| m.entity_type == entity_type && m.entity_id == entity_id)
        .map(|m| m.version)
        .unwrap_or(1)
}

fn live_meta(
    entity_type: &str,
    entity_id: &str,
    version: i64,
    origin_device_id: &str,
    updated_at: &str,
    change_seq: i64,
) -> SyncEntityMeta {
    SyncEntityMeta {
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
        version,
        last_synced_version: version,
        origin_device_id: origin_device_id.to_string(),
        updated_at: updated_at.to_string(),
        deleted_at: None,
        change_seq,
    }
}

fn tombstone_meta(
    entity_type: &str,
    entity_id: &str,
    version: i64,
    origin_device_id: &str,
    deleted_at: &str,
    change_seq: i64,
) -> SyncEntityMeta {
    SyncEntityMeta {
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
        version,
        last_synced_version: version,
        origin_device_id: origin_device_id.to_string(),
        updated_at: deleted_at.to_string(),
        deleted_at: Some(deleted_at.to_string()),
        change_seq,
    }
}

fn apply_manual_note(note: &mut StickyNote, manual: Option<&ManualMergeFields>, now: &str) {
    if let Some(m) = manual {
        if let Some(ref title) = m.title {
            if !title.trim().is_empty() {
                note.title = title.trim().to_string();
            }
        }
        if let Some(ref content) = m.content {
            note.content = content.clone();
        }
        if let Some(ref color) = m.color {
            if !color.trim().is_empty() {
                note.color = color.trim().to_string();
            }
        }
    }
    note.updated_at = now.to_string();
}

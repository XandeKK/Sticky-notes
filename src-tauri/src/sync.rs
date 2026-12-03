use serde::{Deserialize, Serialize};

pub const SYNC_PROTOCOL_VERSION: i32 = 1;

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

/// Real, honest synchronization status snapshot read directly from SQLite sync tables.
/// `protocol_implemented` is explicitly `false` until the LAN transport phase is built.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusSummary {
    pub protocol_implemented: bool,
    pub state: String, // "not_configured" | "ready_for_pairing" (future: "paired" | "syncing" | "error")
    pub state_label: String,
    pub connection_status: String,
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub role: String, // "server" | "client"
    pub paired_peer_id: Option<String>,
    pub paired_peer_name: Option<String>,
    pub paired_peer_host: Option<String>,
    pub last_sync_at: Option<String>,
    pub tracked_entities: usize,
    pub tombstone_count: usize,
    pub latest_change_seq: i64,
    pub pending_changes: usize,
    pub conflict_count: usize,
    pub protocol_version: i32,
}

/// Protocol-ready change envelope designed for Phase 2 bidirectional LAN delta sync.
/// Uses stable string UUIDs, monotonic per-entity versions, tombstones, and change cursors
/// instead of local SQLite rowids.
#[allow(dead_code)]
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

/// Protocol-ready conflict record for future bidirectional merge resolution.
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictRecord {
    pub entity_type: String,
    pub entity_id: String,
    pub local_version: i64,
    pub remote_version: i64,
    pub local_updated_at: String,
    pub remote_updated_at: String,
    pub remote_device_id: String,
}

use crate::db::Database;
use crate::sync::{
    compute_initial_sync_preview, resolve_initial_sync_dataset, ConflictResolutionInput,
    DeltaSyncRequest, DeltaSyncResponse, DiscoveredLanPeer, InitialSyncPreview,
    InitialSyncStrategy, PairingSessionInfo, PendingPairingRequest, ResolvedInitialDataset,
    SyncDatasetSnapshot, SyncHistoryEntry, SyncServerInfo, SyncStatusSummary, DEFAULT_SYNC_PORT,
    MDNS_SERVICE_TYPE, SYNC_PROTOCOL_VERSION,
};
use crate::sync_crypto::{
    decrypt_envelope, encrypt_envelope, hash_auth_token, is_lan_or_loopback_ip, validate_lan_host,
    EncryptedEnvelope, EphemeralKeyPair, NonceReplayGuard,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::sync_crypto::{
    constant_time_eq, detect_lan_ip, generate_pairing_code, render_qr_svg,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use chrono::Duration as ChronoDuration;
use chrono::Utc;
use mdns_sd::{ServiceDaemon, ServiceEvent};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use mdns_sd::ServiceInfo;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Debug, Clone, Default)]
pub struct LiveSyncRuntime {
    pub state: Option<String>,
    pub state_label: Option<String>,
    pub progress_message: Option<String>,
    pub last_error: Option<String>,
    pub server_host: Option<String>,
    pub server_port: Option<u16>,
    pub mdns_active: bool,
}

#[allow(dead_code)]
pub struct ActivePairingState {
    pub info: PairingSessionInfo,
    pub keypair: EphemeralKeyPair,
    pub expires_at_ts: i64,
    pub failed_attempts: u32,
}

#[allow(dead_code)]
pub struct PendingPairingRecord {
    pub public_req: PendingPairingRequest,
    pub client_public_key_b64: String,
    pub session_id: String,
    pub pairing_code: String,
    pub decision: PairingDecision,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub enum PairingDecision {
    Pending,
    Approved,
    Rejected,
}

/// Shared coordinator for both Linux LAN Sync Server and Android LAN Sync Client.
pub struct SyncManager {
    pub db: Arc<Mutex<Database>>,
    pub app: AppHandle,
    pub runtime: Mutex<LiveSyncRuntime>,
    pub replay_guard: Mutex<NonceReplayGuard>,
    pub auto_sync_enabled: AtomicBool,
    pub sync_in_flight: AtomicBool,
    pub active_pairing: Mutex<Option<ActivePairingState>>,
    pub pending_pairings: Mutex<HashMap<String, PendingPairingRecord>>,
    pub ws_tx: broadcast::Sender<String>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub mdns_daemon: Mutex<Option<ServiceDaemon>>,
}

impl SyncManager {
    pub fn new(db: Arc<Mutex<Database>>, app: AppHandle) -> Arc<Self> {
        let (ws_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            db,
            app,
            runtime: Mutex::new(LiveSyncRuntime::default()),
            replay_guard: Mutex::new(NonceReplayGuard::default()),
            auto_sync_enabled: AtomicBool::new(true),
            sync_in_flight: AtomicBool::new(false),
            active_pairing: Mutex::new(None),
            pending_pairings: Mutex::new(HashMap::new()),
            ws_tx,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            mdns_daemon: Mutex::new(None),
        })
    }

    pub fn set_live_state(
        &self,
        state: Option<&str>,
        label: Option<&str>,
        progress: Option<&str>,
        error: Option<&str>,
    ) {
        if let Ok(mut rt) = self.runtime.lock() {
            rt.state = state.map(|s| s.to_string());
            rt.state_label = label.map(|s| s.to_string());
            rt.progress_message = progress.map(|s| s.to_string());
            rt.last_error = error.map(|s| s.to_string());
        }
        let _ = self.emit_sync_status();
    }

    pub fn notify_local_change(&self) {
        let _ = self.ws_tx.send("local_change".to_string());
        let _ = self.emit_sync_status();
    }

    pub fn get_status(&self) -> Result<SyncStatusSummary, String> {
        let rt = self
            .runtime
            .lock()
            .map_err(|e| e.to_string())?
            .clone();
        let guard = self.db.lock().map_err(|e| e.to_string())?;
        guard
            .build_sync_status_summary(
                rt.state.as_deref(),
                rt.state_label.as_deref(),
                rt.progress_message,
                rt.last_error,
                rt.server_host,
                rt.server_port,
                self.auto_sync_enabled.load(Ordering::Relaxed),
            )
            .map_err(|e| e.to_string())
    }

    pub fn emit_sync_status(&self) -> Result<(), String> {
        if let Ok(status) = self.get_status() {
            let _ = self.app.emit("sync-state-changed", status);
        }
        Ok(())
    }

    pub fn set_auto_sync(&self, enabled: bool) -> Result<SyncStatusSummary, String> {
        self.auto_sync_enabled.store(enabled, Ordering::Relaxed);
        self.emit_sync_status()?;
        self.get_status()
    }
}

// ============================================================================
// Wire Request/Response Types
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequestPayload {
    session_id: Option<String>,
    pairing_code: String,
    client_device_id: String,
    client_device_name: String,
    client_platform: String,
    client_public_key_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestAck {
    pub request_id: String,
    pub session_id: String,
    pub server_device_id: String,
    pub server_device_name: String,
    pub server_public_key_b64: String,
    pub status: String, // "waiting_authorization"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPollResult {
    pub status: String, // "waiting_authorization" | "approved" | "rejected" | "expired"
    pub peer_device_id: Option<String>,
    pub peer_name: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRequestBody {
    requester_device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialApplyRequestBody {
    requester_device_id: String,
    requester_device_name: String,
    client_latest_seq: i64,
    dataset: ResolvedInitialDataset,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialApplyAckBody {
    server_device_id: String,
    server_device_name: String,
    server_latest_seq: i64,
    backup_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialSyncExecutionResult {
    pub strategy: InitialSyncStrategy,
    pub added_count: usize,
    pub updated_count: usize,
    pub deleted_count: usize,
    pub resolved_conflicts: usize,
    pub local_backup_id: String,
    pub remote_backup_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaSyncSummaryResult {
    pub peer_device_id: String,
    pub peer_name: String,
    pub pushed_count: usize,
    pub pulled_added: usize,
    pub pulled_updated: usize,
    pub pulled_deleted: usize,
    pub conflicts_detected: usize,
}

// ============================================================================
// LINUX DESKTOP LAN SYNC SERVER (Axum HTTP + WebSocket + mDNS Broadcaster)
// ============================================================================

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod server {
    use super::*;
    use crate::windows;
    use axum::extract::ws::{Message, WebSocket};
    use axum::extract::{ConnectInfo, Path, State, WebSocketUpgrade};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::net::SocketAddr;

    /// Starts the local-network HTTP + WebSocket sync server on Linux desktop.
    /// Binds on LAN port `45821` (with fallback to an OS-assigned port) and registers mDNS.
    pub fn start_lan_sync_server(manager: Arc<SyncManager>) {
        tauri::async_runtime::spawn(async move {
            let bind_addrs = [
                format!("0.0.0.0:{}", DEFAULT_SYNC_PORT),
                "0.0.0.0:0".to_string(),
            ];
            let mut bound_listener = None;
            for addr in &bind_addrs {
                if let Ok(listener) = tokio::net::TcpListener::bind(addr).await {
                    bound_listener = Some(listener);
                    break;
                }
            }

            let Some(listener) = bound_listener else {
                manager.set_live_state(
                    Some("failed"),
                    Some("Sync server failed to bind"),
                    None,
                    Some("Could not open local network sync port."),
                );
                return;
            };

            let port = listener
                .local_addr()
                .map(|a| a.port())
                .unwrap_or(DEFAULT_SYNC_PORT);
            let lan_ip = detect_lan_ip();

            // Register mDNS service (_smartstickynotes._tcp.local.) — graceful fallback if unavailable
            let mdns_ok = register_mdns(&manager, &lan_ip, port);

            if let Ok(mut rt) = manager.runtime.lock() {
                rt.server_host = Some(lan_ip.clone());
                rt.server_port = Some(port);
                rt.mdns_active = mdns_ok;
            }
            let _ = manager.emit_sync_status();

            eprintln!(
                "[sync-server] listening on {}:{} (mDNS={})",
                lan_ip, port, mdns_ok
            );

            let router = Router::new()
                .route("/api/sync/pair/request", post(handle_pair_request))
                .route("/api/sync/pair/status/:request_id", get(handle_pair_status))
                .route("/api/sync/snapshot", post(handle_snapshot))
                .route("/api/sync/initial/apply", post(handle_initial_apply))
                .route("/api/sync/delta", post(handle_delta))
                .route("/api/sync/ws", get(handle_ws_upgrade))
                .with_state(Arc::clone(&manager));

            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
    }

    fn register_mdns(manager: &SyncManager, lan_ip: &str, port: u16) -> bool {
        let Ok(daemon) = ServiceDaemon::new() else {
            return false;
        };
        let (device_id, device_name) = manager
            .db
            .lock()
            .ok()
            .and_then(|g| g.local_device_identity().ok())
            .map(|(id, name, _, _)| (id, name))
            .unwrap_or_else(|| ("linux-server".to_string(), "Linux Desktop".to_string()));

        let instance = format!("SmartStickyNotes-{}", &device_id[..device_id.len().min(10)]);
        let hostname = format!("{}.local.", instance.to_ascii_lowercase());
        let mut props = HashMap::new();
        props.insert("device_id".to_string(), device_id);
        props.insert("device_name".to_string(), device_name);
        props.insert(
            "protocol_version".to_string(),
            SYNC_PROTOCOL_VERSION.to_string(),
        );

        let Ok(info) = ServiceInfo::new(
            MDNS_SERVICE_TYPE,
            &instance,
            &hostname,
            lan_ip,
            port,
            Some(props),
        ) else {
            return false;
        };

        if daemon.register(info).is_ok() {
            if let Ok(mut slot) = manager.mdns_daemon.lock() {
                *slot = Some(daemon);
            }
            return true;
        }
        false
    }

    pub fn get_server_info(manager: &SyncManager) -> Result<SyncServerInfo, String> {
        let rt = manager.runtime.lock().map_err(|e| e.to_string())?.clone();
        let active_pairing = {
            let mut slot = manager.active_pairing.lock().map_err(|e| e.to_string())?;
            if let Some(ref s) = *slot {
                if Utc::now().timestamp() > s.expires_at_ts {
                    *slot = None;
                }
            }
            slot.as_ref().map(|s| s.info.clone())
        };
        let pending_requests = manager
            .pending_pairings
            .lock()
            .map_err(|e| e.to_string())?
            .values()
            .filter(|r| r.decision == PairingDecision::Pending)
            .map(|r| r.public_req.clone())
            .collect();

        Ok(SyncServerInfo {
            running: rt.server_port.is_some(),
            host: rt.server_host.unwrap_or_else(detect_lan_ip),
            port: rt.server_port.unwrap_or(DEFAULT_SYNC_PORT),
            mdns_active: rt.mdns_active,
            active_pairing_session: active_pairing,
            pending_requests,
        })
    }

    /// Creates a new 5-minute pairing session with an ephemeral X25519 keypair, 6-digit temporary code, and SVG QR code.
    pub fn start_pairing_session(manager: &SyncManager) -> Result<PairingSessionInfo, String> {
        let (device_id, device_name, _, _) = manager
            .db
            .lock()
            .map_err(|e| e.to_string())?
            .local_device_identity()
            .map_err(|e| e.to_string())?;
        let rt = manager.runtime.lock().map_err(|e| e.to_string())?.clone();
        let host = rt.server_host.unwrap_or_else(detect_lan_ip);
        let port = rt.server_port.unwrap_or(DEFAULT_SYNC_PORT);

        let keypair = EphemeralKeyPair::generate();
        let session_id = format!("pair-{}", Uuid::new_v4().simple());
        let pairing_code = generate_pairing_code();
        let expires = Utc::now() + ChronoDuration::minutes(5);

        let qr_payload = serde_json::json!({
            "v": SYNC_PROTOCOL_VERSION,
            "sid": session_id,
            "code": pairing_code,
            "host": host,
            "port": port,
            "did": device_id,
            "name": device_name,
            "pk": keypair.public_b64
        })
        .to_string();
        let qr_svg = render_qr_svg(&qr_payload)?;

        let info = PairingSessionInfo {
            session_id: session_id.clone(),
            pairing_code,
            host,
            port,
            server_device_id: device_id,
            server_device_name: device_name,
            server_public_key_b64: keypair.public_b64.clone(),
            qr_payload,
            qr_svg,
            expires_at: expires.to_rfc3339(),
        };

        let mut slot = manager.active_pairing.lock().map_err(|e| e.to_string())?;
        *slot = Some(ActivePairingState {
            info: info.clone(),
            keypair,
            expires_at_ts: expires.timestamp(),
            failed_attempts: 0,
        });
        drop(slot);

        let _ = manager.app.emit("sync-pairing-updated", ());
        Ok(info)
    }

    pub fn cancel_pairing_session(manager: &SyncManager) -> Result<(), String> {
        let mut slot = manager.active_pairing.lock().map_err(|e| e.to_string())?;
        *slot = None;
        let _ = manager.app.emit("sync-pairing-updated", ());
        Ok(())
    }

    /// Explicit authorization on Linux desktop: derives the X25519 + HKDF shared secret and bearer token,
    /// persists the authorized Android peer in SQLite, and unblocks the client's polling request.
    pub fn approve_pairing_request(
        manager: &SyncManager,
        request_id: &str,
    ) -> Result<SyncStatusSummary, String> {
        let (client_id, client_name, client_platform, client_pub, session_id, pairing_code, remote_ip) = {
            let pending = manager.pending_pairings.lock().map_err(|e| e.to_string())?;
            let rec = pending
                .get(request_id)
                .ok_or_else(|| "Pairing request not found or expired.".to_string())?;
            if rec.decision != PairingDecision::Pending {
                return Err("Pairing request has already been processed.".to_string());
            }
            (
                rec.public_req.client_device_id.clone(),
                rec.public_req.client_device_name.clone(),
                rec.public_req.client_platform.clone(),
                rec.client_public_key_b64.clone(),
                rec.session_id.clone(),
                rec.pairing_code.clone(),
                rec.public_req.remote_ip.clone(),
            )
        };

        let server_device_id = manager
            .db
            .lock()
            .map_err(|e| e.to_string())?
            .local_device_id();

        let (shared_secret_b64, auth_token) = {
            let slot = manager.active_pairing.lock().map_err(|e| e.to_string())?;
            let active = slot
                .as_ref()
                .ok_or_else(|| "Pairing session expired before approval.".to_string())?;
            if active.info.session_id != session_id {
                return Err("Pairing session mismatch.".to_string());
            }
            active.keypair.derive_pair_credentials(
                &client_pub,
                &session_id,
                &pairing_code,
                &server_device_id,
                &client_id,
            )?
        };

        let token_hash = hash_auth_token(&client_id, &auth_token);

        {
            let guard = manager.db.lock().map_err(|e| e.to_string())?;
            guard
                .upsert_sync_peer(
                    &client_id,
                    &client_name,
                    &client_platform,
                    "client",
                    Some(&remote_ip),
                    None,
                    &shared_secret_b64,
                    &token_hash,
                    None, // Server stores ONLY the salted SHA-256 hash of the bearer token
                )
                .map_err(|e| e.to_string())?;
        }

        if let Ok(mut pending) = manager.pending_pairings.lock() {
            if let Some(rec) = pending.get_mut(request_id) {
                rec.decision = PairingDecision::Approved;
            }
        }
        // Invalidate the temporary single-use pairing session after approval
        if let Ok(mut slot) = manager.active_pairing.lock() {
            *slot = None;
        }

        manager.set_live_state(
            Some("paired"),
            Some("Paired"),
            Some("Device authorized. Waiting for initial sync choice."),
            None,
        );
        let _ = manager.app.emit("sync-pairing-updated", ());
        manager.get_status()
    }

    pub fn reject_pairing_request(
        manager: &SyncManager,
        request_id: &str,
    ) -> Result<(), String> {
        if let Ok(mut pending) = manager.pending_pairings.lock() {
            if let Some(rec) = pending.get_mut(request_id) {
                rec.decision = PairingDecision::Rejected;
            }
        }
        let _ = manager.app.emit("sync-pairing-updated", ());
        Ok(())
    }

    // ---- Axum Route Handlers ----

    fn verify_lan_client(addr: &SocketAddr) -> Result<(), (StatusCode, String)> {
        if !is_lan_or_loopback_ip(addr.ip()) {
            return Err((
                StatusCode::FORBIDDEN,
                "Synchronization server accepts local network (LAN) peers only.".to_string(),
            ));
        }
        Ok(())
    }

    fn authenticate_peer(
        manager: &SyncManager,
        headers: &HeaderMap,
    ) -> Result<crate::sync::StoredPeerCredentials, (StatusCode, String)> {
        let peer_id = headers
            .get("x-device-id")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .ok_or((StatusCode::UNAUTHORIZED, "Missing X-Device-Id header.".to_string()))?;

        let auth_header = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let token = auth_header
            .strip_prefix("Bearer ")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .ok_or((StatusCode::UNAUTHORIZED, "Missing Bearer authorization token.".to_string()))?;

        let guard = manager
            .db
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "DB lock poisoned.".to_string()))?;
        let peer = guard
            .get_peer_credentials(peer_id)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .ok_or((StatusCode::UNAUTHORIZED, "Unknown device.".to_string()))?;

        if peer.revoked_at.is_some() || peer.auth_token_hash.is_empty() {
            return Err((
                StatusCode::UNAUTHORIZED,
                "Device access has been revoked.".to_string(),
            ));
        }

        let computed = hash_auth_token(peer_id, token);
        if !constant_time_eq(&computed, &peer.auth_token_hash) {
            return Err((StatusCode::UNAUTHORIZED, "Invalid authentication credentials.".to_string()));
        }

        Ok(peer)
    }

    async fn handle_pair_request(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        Json(req): Json<PairRequestPayload>,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        if req.client_device_id.trim().is_empty() || req.client_public_key_b64.trim().is_empty() {
            return (StatusCode::BAD_REQUEST, "Incomplete pairing request.".to_string())
                .into_response();
        }

        let (session_id, pairing_code, server_device_id, server_device_name, server_pub) = {
            let Ok(mut slot) = manager.active_pairing.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Lock error".to_string())
                    .into_response();
            };
            let Some(ref mut active) = *slot else {
                return (
                    StatusCode::FORBIDDEN,
                    "No active pairing session on computer. Open Pair New Device on Linux first."
                        .to_string(),
                )
                    .into_response();
            };
            if Utc::now().timestamp() > active.expires_at_ts {
                *slot = None;
                return (
                    StatusCode::GONE,
                    "Pairing code expired. Generate a new code on Linux.".to_string(),
                )
                    .into_response();
            }
            if active.failed_attempts >= 5 {
                *slot = None;
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    "Too many invalid pairing attempts. Generate a new code on Linux.".to_string(),
                )
                    .into_response();
            }
            if let Some(ref sid) = req.session_id {
                if !sid.is_empty() && sid != &active.info.session_id {
                    active.failed_attempts += 1;
                    return (StatusCode::UNAUTHORIZED, "Pairing session ID mismatch.".to_string())
                        .into_response();
                }
            }
            if !constant_time_eq(req.pairing_code.trim(), &active.info.pairing_code) {
                active.failed_attempts += 1;
                return (StatusCode::UNAUTHORIZED, "Invalid pairing code.".to_string())
                    .into_response();
            }

            (
                active.info.session_id.clone(),
                active.info.pairing_code.clone(),
                active.info.server_device_id.clone(),
                active.info.server_device_name.clone(),
                active.info.server_public_key_b64.clone(),
            )
        };

        let request_id = format!("preq-{}", Uuid::new_v4().simple());
        let pending_req = PendingPairingRequest {
            request_id: request_id.clone(),
            client_device_id: req.client_device_id.clone(),
            client_device_name: if req.client_device_name.trim().is_empty() {
                "Android Device".to_string()
            } else {
                req.client_device_name.trim().to_string()
            },
            client_platform: req.client_platform.clone(),
            remote_ip: addr.ip().to_string(),
            requested_at: Utc::now().to_rfc3339(),
        };

        if let Ok(mut map) = manager.pending_pairings.lock() {
            map.insert(
                request_id.clone(),
                PendingPairingRecord {
                    public_req: pending_req.clone(),
                    client_public_key_b64: req.client_public_key_b64,
                    session_id: session_id.clone(),
                    pairing_code,
                    decision: PairingDecision::Pending,
                },
            );
        }

        manager.set_live_state(
            Some("waiting_authorization"),
            Some("Waiting for authorization"),
            Some(&format!(
                "{} is requesting to pair — approve or reject in Settings.",
                pending_req.client_device_name
            )),
            None,
        );
        let _ = manager.app.emit("sync-pairing-request", pending_req);

        (
            StatusCode::OK,
            Json(PairRequestAck {
                request_id,
                session_id,
                server_device_id,
                server_device_name,
                server_public_key_b64: server_pub,
                status: "waiting_authorization".to_string(),
            }),
        )
            .into_response()
    }

    async fn handle_pair_status(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        Path(request_id): Path<String>,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        let decision = manager
            .pending_pairings
            .lock()
            .ok()
            .and_then(|map| map.get(&request_id).map(|r| r.decision.clone()));

        let status = match decision {
            Some(PairingDecision::Pending) => "waiting_authorization",
            Some(PairingDecision::Approved) => "approved",
            Some(PairingDecision::Rejected) => "rejected",
            None => "expired",
        };
        (
            StatusCode::OK,
            Json(serde_json::json!({ "status": status })),
        )
            .into_response()
    }

    async fn handle_snapshot(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        headers: HeaderMap,
        Json(envelope): Json<EncryptedEnvelope>,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        let peer = match authenticate_peer(&manager, &headers) {
            Ok(p) => p,
            Err(e) => return e.into_response(),
        };

        let server_id = match manager.db.lock() {
            Ok(g) => g.local_device_id(),
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "DB error").into_response(),
        };

        {
            let Ok(mut guard) = manager.replay_guard.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Guard error").into_response();
            };
            if let Err(e) = decrypt_envelope::<SnapshotRequestBody>(
                &peer.shared_secret_b64,
                &peer.peer_device_id,
                &server_id,
                "/api/sync/snapshot",
                &envelope,
                Some(&mut guard),
            ) {
                return (StatusCode::UNAUTHORIZED, e).into_response();
            }
        }

        manager.set_live_state(
            Some("preparing_initial"),
            Some("Preparing initial synchronization"),
            Some(&format!("Sending read-only preview snapshot to {}", peer.peer_name)),
            None,
        );

        let snapshot = match manager.db.lock() {
            Ok(g) => match g.export_sync_snapshot() {
                Ok(s) => s,
                Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
            },
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "DB lock error").into_response(),
        };

        manager.set_live_state(
            Some("waiting_confirmation"),
            Some("Waiting for confirmation"),
            Some(&format!("Waiting for {} to confirm initial sync", peer.peer_name)),
            None,
        );

        match encrypt_envelope(
            &peer.shared_secret_b64,
            SYNC_PROTOCOL_VERSION,
            &server_id,
            &peer.peer_device_id,
            "/api/sync/snapshot",
            &snapshot,
        ) {
            Ok(enc) => (StatusCode::OK, Json(enc)).into_response(),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        }
    }

    async fn handle_initial_apply(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        headers: HeaderMap,
        Json(envelope): Json<EncryptedEnvelope>,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        let peer = match authenticate_peer(&manager, &headers) {
            Ok(p) => p,
            Err(e) => return e.into_response(),
        };

        let started_at = Utc::now().to_rfc3339();
        let (server_id, server_name) = match manager.db.lock() {
            Ok(g) => g
                .local_device_identity()
                .map(|(id, name, _, _)| (id, name))
                .unwrap_or_else(|_| (g.local_device_id(), "Linux Desktop".to_string())),
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "DB error").into_response(),
        };

        let req_body: InitialApplyRequestBody = {
            let Ok(mut guard) = manager.replay_guard.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Guard error").into_response();
            };
            match decrypt_envelope(
                &peer.shared_secret_b64,
                &peer.peer_device_id,
                &server_id,
                "/api/sync/initial/apply",
                &envelope,
                Some(&mut guard),
            ) {
                Ok(b) => b,
                Err(e) => return (StatusCode::UNAUTHORIZED, e).into_response(),
            }
        };

        manager.set_live_state(
            Some("synchronizing"),
            Some("Synchronizing"),
            Some("Creating pre-sync backup and applying initial synchronization..."),
            None,
        );

        let result = {
            let Ok(mut db_guard) = manager.db.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "DB lock error").into_response();
            };

            // 1. Always create a recoverable pre-sync backup before applying initial sync!
            let backup = match db_guard.create_sync_backup(&format!(
                "pre-initial-sync-{}",
                req_body.dataset.strategy.as_str()
            )) {
                Ok(b) => b,
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("Failed to create Linux pre-sync backup: {}", e),
                    )
                        .into_response();
                }
            };

            // 2. Apply validated dataset atomically inside a single SQLite transaction
            match db_guard.apply_resolved_initial_dataset(
                &req_body.dataset,
                &peer.peer_device_id,
                &peer.peer_name,
                req_body.client_latest_seq,
            ) {
                Ok(server_latest_seq) => {
                    let _ = db_guard.record_sync_history(&SyncHistoryEntry {
                        id: format!("sh-{}", Uuid::new_v4().simple()),
                        started_at: started_at.clone(),
                        completed_at: Utc::now().to_rfc3339(),
                        source_device_id: peer.peer_device_id.clone(),
                        source_device_name: peer.peer_name.clone(),
                        target_device_id: server_id.clone(),
                        target_device_name: server_name.clone(),
                        sync_type: req_body.dataset.strategy.sync_type_label().to_string(),
                        added_count: req_body.dataset.added_count,
                        updated_count: req_body.dataset.updated_count,
                        deleted_count: req_body.dataset.deleted_count,
                        resolved_conflicts: req_body.dataset.resolved_conflicts,
                        status: "success".to_string(),
                        error_message: None,
                    });
                    Ok((server_latest_seq, backup.id))
                }
                Err(err) => {
                    let _ = db_guard.record_sync_history(&SyncHistoryEntry {
                        id: format!("sh-{}", Uuid::new_v4().simple()),
                        started_at: started_at.clone(),
                        completed_at: Utc::now().to_rfc3339(),
                        source_device_id: peer.peer_device_id.clone(),
                        source_device_name: peer.peer_name.clone(),
                        target_device_id: server_id.clone(),
                        target_device_name: server_name.clone(),
                        sync_type: req_body.dataset.strategy.sync_type_label().to_string(),
                        added_count: 0,
                        updated_count: 0,
                        deleted_count: 0,
                        resolved_conflicts: 0,
                        status: "failed".to_string(),
                        error_message: Some(err.clone()),
                    });
                    Err(err)
                }
            }
        };

        match result {
            Ok((server_latest_seq, backup_id)) => {
                // Refresh desktop windows & emit notes-changed
                windows::restore_startup_windows(&manager.app, &manager.db);
                let _ = manager.app.emit("notes-changed", ());
                manager.set_live_state(Some("up_to_date"), Some("Up to date"), None, None);

                let ack = InitialApplyAckBody {
                    server_device_id: server_id.clone(),
                    server_device_name: server_name,
                    server_latest_seq,
                    backup_id,
                };
                match encrypt_envelope(
                    &peer.shared_secret_b64,
                    SYNC_PROTOCOL_VERSION,
                    &server_id,
                    &peer.peer_device_id,
                    "/api/sync/initial/apply",
                    &ack,
                ) {
                    Ok(enc) => (StatusCode::OK, Json(enc)).into_response(),
                    Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
                }
            }
            Err(err) => {
                manager.set_live_state(
                    Some("failed"),
                    Some("Synchronization failed"),
                    None,
                    Some(&err),
                );
                (StatusCode::BAD_REQUEST, err).into_response()
            }
        }
    }

    async fn handle_delta(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        headers: HeaderMap,
        Json(envelope): Json<EncryptedEnvelope>,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        let peer = match authenticate_peer(&manager, &headers) {
            Ok(p) => p,
            Err(e) => return e.into_response(),
        };

        if !peer.initial_sync_completed {
            return (
                StatusCode::PRECONDITION_REQUIRED,
                "Initial synchronization must be completed before incremental delta sync."
                    .to_string(),
            )
                .into_response();
        }

        let started_at = Utc::now().to_rfc3339();
        let (server_id, server_name) = match manager.db.lock() {
            Ok(g) => g
                .local_device_identity()
                .map(|(id, name, _, _)| (id, name))
                .unwrap_or_else(|_| (g.local_device_id(), "Linux Desktop".to_string())),
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "DB error").into_response(),
        };

        let delta_req: DeltaSyncRequest = {
            let Ok(mut guard) = manager.replay_guard.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "Guard error").into_response();
            };
            match decrypt_envelope(
                &peer.shared_secret_b64,
                &peer.peer_device_id,
                &server_id,
                "/api/sync/delta",
                &envelope,
                Some(&mut guard),
            ) {
                Ok(b) => b,
                Err(e) => return (StatusCode::UNAUTHORIZED, e).into_response(),
            }
        };

        manager.set_live_state(
            Some("synchronizing"),
            Some("Synchronizing"),
            Some(&format!("Exchanging incremental changes with {}", peer.peer_name)),
            None,
        );

        let response_res = {
            let Ok(mut db_guard) = manager.db.lock() else {
                return (StatusCode::INTERNAL_SERVER_ERROR, "DB lock error").into_response();
            };

            // 1. Apply client's incremental changes atomically
            let apply_res = db_guard.apply_delta_changes(&peer.peer_device_id, &delta_req.changes);
            match apply_res {
                Ok(outcome) => {
                    // 2. Collect server's incremental changes since client's last cursor
                    let (server_latest_seq, server_changes) = match db_guard
                        .collect_delta_changes_since(
                            &peer.peer_device_id,
                            delta_req.last_received_remote_seq,
                        ) {
                        Ok(pair) => pair,
                        Err(e) => {
                            return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
                                .into_response();
                        }
                    };

                    let status_str = if !outcome.conflicts.is_empty() {
                        "resolving_conflicts"
                    } else {
                        "up_to_date"
                    };
                    let _ = db_guard.update_peer_cursors(
                        &peer.peer_device_id,
                        &peer.peer_name,
                        server_latest_seq,
                        delta_req.sender_latest_seq,
                        status_str,
                    );
                    let _ = db_guard.mark_pushed_and_prune_tombstones(server_latest_seq);

                    if outcome.added > 0
                        || outcome.updated > 0
                        || outcome.deleted > 0
                        || !server_changes.is_empty()
                        || !outcome.conflicts.is_empty()
                    {
                        let _ = db_guard.record_sync_history(&SyncHistoryEntry {
                            id: format!("sh-{}", Uuid::new_v4().simple()),
                            started_at: started_at.clone(),
                            completed_at: Utc::now().to_rfc3339(),
                            source_device_id: peer.peer_device_id.clone(),
                            source_device_name: peer.peer_name.clone(),
                            target_device_id: server_id.clone(),
                            target_device_name: server_name.clone(),
                            sync_type: "incremental_auto".to_string(),
                            added_count: outcome.added,
                            updated_count: outcome.updated,
                            deleted_count: outcome.deleted,
                            resolved_conflicts: 0,
                            status: "success".to_string(),
                            error_message: None,
                        });
                    }

                    Ok(DeltaSyncResponse {
                        protocol_version: SYNC_PROTOCOL_VERSION,
                        server_device_id: server_id.clone(),
                        server_device_name: server_name.clone(),
                        ack_client_seq: delta_req.sender_latest_seq,
                        server_latest_seq,
                        changes: server_changes,
                        applied_added: outcome.added,
                        applied_updated: outcome.updated,
                        applied_deleted: outcome.deleted,
                        conflicts_detected: outcome.conflicts.len(),
                    })
                }
                Err(err) => Err(err),
            }
        };

        match response_res {
            Ok(resp) => {
                if resp.applied_added > 0 || resp.applied_updated > 0 || resp.applied_deleted > 0 {
                    windows::restore_startup_windows(&manager.app, &manager.db);
                    let _ = manager.app.emit("notes-changed", ());
                }
                if resp.conflicts_detected > 0 {
                    manager.set_live_state(
                        Some("resolving_conflicts"),
                        Some("Resolving conflicts"),
                        Some(&format!(
                            "{} conflict(s) require manual resolution",
                            resp.conflicts_detected
                        )),
                        None,
                    );
                } else {
                    manager.set_live_state(Some("up_to_date"), Some("Up to date"), None, None);
                }

                match encrypt_envelope(
                    &peer.shared_secret_b64,
                    SYNC_PROTOCOL_VERSION,
                    &server_id,
                    &peer.peer_device_id,
                    "/api/sync/delta",
                    &resp,
                ) {
                    Ok(enc) => (StatusCode::OK, Json(enc)).into_response(),
                    Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
                }
            }
            Err(err) => {
                manager.set_live_state(
                    Some("failed"),
                    Some("Synchronization failed"),
                    None,
                    Some(&err),
                );
                (StatusCode::BAD_REQUEST, err).into_response()
            }
        }
    }

    async fn handle_ws_upgrade(
        ConnectInfo(addr): ConnectInfo<SocketAddr>,
        State(manager): State<Arc<SyncManager>>,
        headers: HeaderMap,
        ws: WebSocketUpgrade,
    ) -> impl IntoResponse {
        if let Err(e) = verify_lan_client(&addr) {
            return e.into_response();
        }
        if let Err(e) = authenticate_peer(&manager, &headers) {
            return e.into_response();
        }
        ws.on_upgrade(move |socket| handle_ws_connection(socket, manager))
    }

    async fn handle_ws_connection(mut socket: WebSocket, manager: Arc<SyncManager>) {
        let mut rx = manager.ws_tx.subscribe();
        let _ = socket
            .send(Message::Text(
                serde_json::json!({ "event": "connected" }).to_string(),
            ))
            .await;

        loop {
            tokio::select! {
                Ok(msg) = rx.recv() => {
                    let payload = serde_json::json!({ "event": msg }).to_string();
                    if socket.send(Message::Text(payload)).await.is_err() {
                        break;
                    }
                }
                incoming = socket.recv() => {
                    match incoming {
                        Some(Ok(Message::Ping(p))) => {
                            let _ = socket.send(Message::Pong(p)).await;
                        }
                        Some(Ok(Message::Close(_))) | None => break,
                        _ => {}
                    }
                }
            }
        }
    }
}

// ============================================================================
// CROSS-PLATFORM LAN SYNC CLIENT (Android + Optional Desktop Client Helpers)
// ============================================================================

/// Discovers Linux Smart Sticky Notes servers advertising `_smartstickynotes._tcp.local.` via mDNS.
/// Returns an empty list gracefully if mDNS is blocked on the network (manual IP:port fallback always works).
pub async fn discover_lan_peers() -> Vec<DiscoveredLanPeer> {
    tokio::task::spawn_blocking(|| {
        let Ok(daemon) = ServiceDaemon::new() else {
            return Vec::new();
        };
        let Ok(receiver) = daemon.browse(MDNS_SERVICE_TYPE) else {
            let _ = daemon.shutdown();
            return Vec::new();
        };

        let deadline = std::time::Instant::now() + Duration::from_millis(1200);
        let mut found: HashMap<String, DiscoveredLanPeer> = HashMap::new();

        while std::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            match receiver.recv_timeout(remaining.min(Duration::from_millis(150))) {
                Ok(ServiceEvent::ServiceResolved(info)) => {
                    let props = info.get_properties();
                    let device_id = props
                        .get_property_val_str("device_id")
                        .unwrap_or_default()
                        .to_string();
                    let device_name = props
                        .get_property_val_str("device_name")
                        .unwrap_or("Linux Desktop")
                        .to_string();
                    let proto = props
                        .get_property_val_str("protocol_version")
                        .and_then(|s| s.parse::<i32>().ok())
                        .unwrap_or(SYNC_PROTOCOL_VERSION);

                    if let Some(ip) = info
                        .get_addresses()
                        .iter()
                        .find(|ip| is_lan_or_loopback_ip(**ip) && !ip.is_loopback())
                        .or_else(|| info.get_addresses().iter().next())
                    {
                        let key = if device_id.is_empty() {
                            format!("{}:{}", ip, info.get_port())
                        } else {
                            device_id.clone()
                        };
                        found.insert(
                            key,
                            DiscoveredLanPeer {
                                device_id,
                                device_name,
                                host: ip.to_string(),
                                port: info.get_port(),
                                protocol_version: proto,
                            },
                        );
                    }
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }

        let _ = daemon.shutdown();
        found.into_values().collect()
    })
    .await
    .unwrap_or_default()
}

/// Active client-side pairing handshake waiting for explicit approval on Linux desktop.
#[derive(Clone)]
pub struct PendingClientHandshake {
    pub request_id: String,
    pub session_id: String,
    pub pairing_code: String,
    pub host: String,
    pub port: u16,
    pub server_device_id: String,
    pub server_device_name: String,
    pub shared_secret_b64: String,
    pub auth_token: String,
}

static CLIENT_HANDSHAKE: std::sync::OnceLock<Mutex<Option<PendingClientHandshake>>> =
    std::sync::OnceLock::new();

fn client_handshake_slot() -> &'static Mutex<Option<PendingClientHandshake>> {
    CLIENT_HANDSHAKE.get_or_init(|| Mutex::new(None))
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| format!("Failed to initialize LAN HTTP client: {}", e))
}

/// Step 1 of Android pairing: connects to the Linux server on LAN, sends the 6-digit temporary code
/// and ephemeral X25519 public key, and waits for explicit authorization on Linux.
pub async fn request_device_pairing(
    manager: &SyncManager,
    host: String,
    port: u16,
    pairing_code: String,
    session_id: Option<String>,
) -> Result<PairRequestAck, String> {
    let valid_host = validate_lan_host(&host)?;
    let trimmed_code = pairing_code.trim().to_string();
    if trimmed_code.len() != 6 || !trimmed_code.chars().all(|c| c.is_ascii_digit()) {
        return Err("Enter the 6-digit temporary pairing code shown on your computer.".to_string());
    }

    manager.set_live_state(
        Some("connecting"),
        Some("Connecting"),
        Some(&format!("Connecting to {}:{}...", valid_host, port)),
        None,
    );

    let (client_id, client_name, client_platform, _) = manager
        .db
        .lock()
        .map_err(|e| e.to_string())?
        .local_device_identity()
        .map_err(|e| e.to_string())?;

    let keypair = EphemeralKeyPair::generate();
    let payload = PairRequestPayload {
        session_id,
        pairing_code: trimmed_code.clone(),
        client_device_id: client_id.clone(),
        client_device_name: client_name,
        client_platform,
        client_public_key_b64: keypair.public_b64.clone(),
    };

    let url = format!("http://{}:{}/api/sync/pair/request", valid_host, port);
    let client = build_http_client()?;
    let resp = client.post(&url).json(&payload).send().await.map_err(|e| {
        let msg = format!(
            "Could not reach computer at {}:{}. Ensure both devices are on the same Wi-Fi/LAN. ({})",
            valid_host, port, e
        );
        manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&msg));
        msg
    })?;

    if !resp.status().is_success() {
        let err_text = resp.text().await.unwrap_or_else(|_| "Pairing request rejected.".to_string());
        manager.set_live_state(
            Some("failed"),
            Some("Synchronization failed"),
            None,
            Some(&err_text),
        );
        return Err(err_text);
    }

    let ack: PairRequestAck = resp
        .json()
        .await
        .map_err(|e| format!("Invalid pairing response from computer: {}", e))?;

    // Derive shared AEAD key and bearer auth token locally via X25519 + HKDF (never sent over wire)
    let (shared_secret_b64, auth_token) = keypair.derive_pair_credentials(
        &ack.server_public_key_b64,
        &ack.session_id,
        &trimmed_code,
        &ack.server_device_id,
        &client_id,
    )?;

    if let Ok(mut slot) = client_handshake_slot().lock() {
        *slot = Some(PendingClientHandshake {
            request_id: ack.request_id.clone(),
            session_id: ack.session_id.clone(),
            pairing_code: trimmed_code,
            host: valid_host,
            port,
            server_device_id: ack.server_device_id.clone(),
            server_device_name: ack.server_device_name.clone(),
            shared_secret_b64,
            auth_token,
        });
    }

    manager.set_live_state(
        Some("waiting_authorization"),
        Some("Waiting for authorization"),
        Some(&format!(
            "Approve this device on {} to complete pairing.",
            ack.server_device_name
        )),
        None,
    );

    Ok(ack)
}

/// Step 2 of Android pairing: polls the Linux server until the user clicks Authorize or Reject.
pub async fn poll_pairing_status(manager: &SyncManager) -> Result<PairPollResult, String> {
    let hs = client_handshake_slot()
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No active pairing request.".to_string())?;

    let url = format!(
        "http://{}:{}/api/sync/pair/status/{}",
        hs.host, hs.port, hs.request_id
    );
    let client = build_http_client()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Lost connection while waiting for authorization: {}", e))?;

    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid pairing status response: {}", e))?;
    let status = body
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("expired")
        .to_string();

    if status == "approved" {
        let token_hash = hash_auth_token(&hs.server_device_id, &hs.auth_token);
        {
            let guard = manager.db.lock().map_err(|e| e.to_string())?;
            guard
                .upsert_sync_peer(
                    &hs.server_device_id,
                    &hs.server_device_name,
                    "linux",
                    "server",
                    Some(&hs.host),
                    Some(hs.port),
                    &hs.shared_secret_b64,
                    &token_hash,
                    Some(&hs.auth_token),
                )
                .map_err(|e| e.to_string())?;
        }
        if let Ok(mut slot) = client_handshake_slot().lock() {
            *slot = None;
        }
        manager.set_live_state(
            Some("paired"),
            Some("Paired"),
            Some("Paired! Choose how to perform your initial synchronization."),
            None,
        );
        return Ok(PairPollResult {
            status: "approved".to_string(),
            peer_device_id: Some(hs.server_device_id),
            peer_name: Some(hs.server_device_name),
            host: Some(hs.host),
            port: Some(hs.port),
        });
    }

    if status == "rejected" || status == "expired" {
        if let Ok(mut slot) = client_handshake_slot().lock() {
            *slot = None;
        }
        let msg = if status == "rejected" {
            "Pairing request was rejected on the computer."
        } else {
            "Pairing session expired. Start pairing again."
        };
        manager.set_live_state(Some("disconnected"), Some("Disconnected"), None, Some(msg));
    }

    Ok(PairPollResult {
        status,
        peer_device_id: None,
        peer_name: None,
        host: Some(hs.host),
        port: Some(hs.port),
    })
}

async fn fetch_remote_snapshot(
    manager: &SyncManager,
    peer: &crate::sync::StoredPeerCredentials,
) -> Result<SyncDatasetSnapshot, String> {
    let host = peer
        .peer_host
        .as_deref()
        .ok_or_else(|| "Paired computer has no LAN host configured.".to_string())?;
    let port = peer.peer_port.unwrap_or(DEFAULT_SYNC_PORT);
    let token = peer
        .auth_token_client
        .as_deref()
        .ok_or_else(|| "Missing client authentication credentials for peer.".to_string())?;
    let valid_host = validate_lan_host(host)?;

    let local_id = manager
        .db
        .lock()
        .map_err(|e| e.to_string())?
        .local_device_id();

    let req_body = SnapshotRequestBody {
        requester_device_id: local_id.clone(),
    };
    let enc = encrypt_envelope(
        &peer.shared_secret_b64,
        SYNC_PROTOCOL_VERSION,
        &local_id,
        &peer.peer_device_id,
        "/api/sync/snapshot",
        &req_body,
    )?;

    let url = format!("http://{}:{}/api/sync/snapshot", valid_host, port);
    let client = build_http_client()?;
    let resp = client
        .post(&url)
        .header("X-Device-Id", &local_id)
        .header("Authorization", format!("Bearer {}", token))
        .json(&enc)
        .send()
        .await
        .map_err(|e| format!("Unable to reach computer at {}:{}: {}", valid_host, port, e))?;

    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("Authorization failed: this device may have been revoked on the computer.".to_string());
    }
    if !resp.status().is_success() {
        let txt = resp.text().await.unwrap_or_else(|_| "Snapshot request failed.".to_string());
        return Err(txt);
    }

    let enc_resp: EncryptedEnvelope = resp
        .json()
        .await
        .map_err(|e| format!("Invalid encrypted snapshot response: {}", e))?;

    let mut guard = manager.replay_guard.lock().map_err(|e| e.to_string())?;
    decrypt_envelope(
        &peer.shared_secret_b64,
        &peer.peer_device_id,
        &local_id,
        "/api/sync/snapshot",
        &enc_resp,
        Some(&mut guard),
    )
}

/// Generates the read-only Initial Synchronization Preview WITHOUT modifying either database.
pub async fn preview_initial_sync(
    manager: &SyncManager,
    peer_device_id: &str,
    strategy: InitialSyncStrategy,
) -> Result<InitialSyncPreview, String> {
    manager.set_live_state(
        Some("preparing_initial"),
        Some("Preparing initial synchronization"),
        Some("Fetching read-only preview from computer..."),
        None,
    );

    let (peer, local_snapshot) = {
        let guard = manager.db.lock().map_err(|e| e.to_string())?;
        let peer = guard
            .get_peer_credentials(peer_device_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Paired peer not found.".to_string())?;
        if peer.revoked_at.is_some() {
            return Err("This peer has been revoked. Pair again to synchronize.".to_string());
        }
        let snap = guard.export_sync_snapshot().map_err(|e| e.to_string())?;
        (peer, snap)
    };

    let computer_snapshot = match fetch_remote_snapshot(manager, &peer).await {
        Ok(s) => s,
        Err(err) => {
            manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&err));
            return Err(err);
        }
    };

    let preview = compute_initial_sync_preview(&computer_snapshot, &local_snapshot, strategy)?;
    manager.set_live_state(
        Some("waiting_confirmation"),
        Some("Waiting for confirmation"),
        Some("Review preview and confirm to begin synchronization."),
        None,
    );
    Ok(preview)
}

/// Executes the confirmed Initial Synchronization:
/// 1. Re-fetches computer snapshot and resolves dataset with user's explicit conflict resolutions.
/// 2. Creates recoverable pre-sync backup locally AND instructs computer to back up and commit atomically.
/// 3. Commits locally atomically ONLY after computer confirms commit.
pub async fn execute_initial_sync(
    manager: &SyncManager,
    peer_device_id: &str,
    strategy: InitialSyncStrategy,
    resolutions: Vec<ConflictResolutionInput>,
) -> Result<InitialSyncExecutionResult, String> {
    if manager
        .sync_in_flight
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("A synchronization operation is already in progress.".to_string());
    }

    let started_at = Utc::now().to_rfc3339();
    let res = execute_initial_sync_inner(manager, peer_device_id, strategy, &resolutions, &started_at)
        .await;
    manager.sync_in_flight.store(false, Ordering::SeqCst);
    res
}

async fn execute_initial_sync_inner(
    manager: &SyncManager,
    peer_device_id: &str,
    strategy: InitialSyncStrategy,
    resolutions: &[ConflictResolutionInput],
    started_at: &str,
) -> Result<InitialSyncExecutionResult, String> {
    manager.set_live_state(
        Some("synchronizing"),
        Some("Synchronizing"),
        Some("Preparing validated initial dataset and creating pre-sync backup..."),
        None,
    );

    let (peer, local_snapshot) = {
        let guard = manager.db.lock().map_err(|e| e.to_string())?;
        let peer = guard
            .get_peer_credentials(peer_device_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Paired peer not found.".to_string())?;
        if peer.revoked_at.is_some() {
            return Err("This peer has been revoked.".to_string());
        }
        let snap = guard.export_sync_snapshot().map_err(|e| e.to_string())?;
        (peer, snap)
    };

    let computer_snapshot = fetch_remote_snapshot(manager, &peer).await.map_err(|e| {
        manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&e));
        e
    })?;

    // Resolve and validate completely BEFORE modifying either database
    let resolved = resolve_initial_sync_dataset(
        &computer_snapshot,
        &local_snapshot,
        strategy,
        resolutions,
        &local_snapshot.device_id,
    )
    .map_err(|e| {
        manager.set_live_state(
            Some("resolving_conflicts"),
            Some("Resolving conflicts"),
            None,
            Some(&e),
        );
        e
    })?;

    // Create recoverable pre-sync SQLite backup on Android BEFORE applying changes
    let local_backup = {
        let guard = manager.db.lock().map_err(|e| e.to_string())?;
        guard
            .create_sync_backup(&format!("pre-initial-sync-{}", strategy.as_str()))
            .map_err(|e| format!("Failed to create pre-sync backup on device: {}", e))?
    };

    let host = peer
        .peer_host
        .as_deref()
        .ok_or_else(|| "Missing computer host.".to_string())?;
    let port = peer.peer_port.unwrap_or(DEFAULT_SYNC_PORT);
    let token = peer
        .auth_token_client
        .as_deref()
        .ok_or_else(|| "Missing client credentials.".to_string())?;
    let valid_host = validate_lan_host(host)?;

    let apply_body = InitialApplyRequestBody {
        requester_device_id: local_snapshot.device_id.clone(),
        requester_device_name: local_snapshot.device_name.clone(),
        client_latest_seq: resolved
            .metadata
            .iter()
            .map(|m| m.change_seq)
            .max()
            .unwrap_or(0),
        dataset: resolved.clone(),
    };

    let enc = encrypt_envelope(
        &peer.shared_secret_b64,
        SYNC_PROTOCOL_VERSION,
        &local_snapshot.device_id,
        &peer.peer_device_id,
        "/api/sync/initial/apply",
        &apply_body,
    )?;

    let url = format!("http://{}:{}/api/sync/initial/apply", valid_host, port);
    let client = build_http_client()?;
    let resp = client
        .post(&url)
        .header("X-Device-Id", &local_snapshot.device_id)
        .header("Authorization", format!("Bearer {}", token))
        .json(&enc)
        .send()
        .await
        .map_err(|e| {
            let msg = format!(
                "Network interrupted while applying initial sync: {}. Your local database was not modified.",
                e
            );
            record_failed_history(
                manager,
                started_at,
                &local_snapshot.device_id,
                &local_snapshot.device_name,
                &peer.peer_device_id,
                &peer.peer_name,
                strategy.sync_type_label(),
                &msg,
            );
            manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&msg));
            msg
        })?;

    if !resp.status().is_success() {
        let err_txt = resp
            .text()
            .await
            .unwrap_or_else(|_| "Computer rejected initial synchronization dataset.".to_string());
        record_failed_history(
            manager,
            started_at,
            &local_snapshot.device_id,
            &local_snapshot.device_name,
            &peer.peer_device_id,
            &peer.peer_name,
            strategy.sync_type_label(),
            &err_txt,
        );
        manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&err_txt));
        return Err(err_txt);
    }

    let enc_ack: EncryptedEnvelope = resp
        .json()
        .await
        .map_err(|e| format!("Invalid encrypted ACK from computer: {}", e))?;
    let ack: InitialApplyAckBody = {
        let mut guard = manager.replay_guard.lock().map_err(|e| e.to_string())?;
        decrypt_envelope(
            &peer.shared_secret_b64,
            &peer.peer_device_id,
            &local_snapshot.device_id,
            "/api/sync/initial/apply",
            &enc_ack,
            Some(&mut guard),
        )?
    };

    // Commit atomically locally ONLY after Linux acknowledged its own atomic commit
    {
        let mut guard = manager.db.lock().map_err(|e| e.to_string())?;
        guard.apply_resolved_initial_dataset(
            &resolved,
            &peer.peer_device_id,
            &peer.peer_name,
            ack.server_latest_seq,
        )?;
        let _ = guard.record_sync_history(&SyncHistoryEntry {
            id: format!("sh-{}", Uuid::new_v4().simple()),
            started_at: started_at.to_string(),
            completed_at: Utc::now().to_rfc3339(),
            source_device_id: local_snapshot.device_id.clone(),
            source_device_name: local_snapshot.device_name.clone(),
            target_device_id: peer.peer_device_id.clone(),
            target_device_name: peer.peer_name.clone(),
            sync_type: strategy.sync_type_label().to_string(),
            added_count: resolved.added_count,
            updated_count: resolved.updated_count,
            deleted_count: resolved.deleted_count,
            resolved_conflicts: resolved.resolved_conflicts,
            status: "success".to_string(),
            error_message: None,
        });
    }

    let _ = manager.app.emit("notes-changed", ());
    manager.set_live_state(Some("up_to_date"), Some("Up to date"), None, None);

    Ok(InitialSyncExecutionResult {
        strategy,
        added_count: resolved.added_count,
        updated_count: resolved.updated_count,
        deleted_count: resolved.deleted_count,
        resolved_conflicts: resolved.resolved_conflicts,
        local_backup_id: local_backup.id,
        remote_backup_id: ack.backup_id,
    })
}

/// Performs an incremental bidirectional delta sync with the paired Linux computer.
/// Never transfers the full database — only records with `change_seq > last_pushed_seq`.
pub async fn trigger_incremental_sync(
    manager: &SyncManager,
    peer_device_id: Option<String>,
    is_manual: bool,
) -> Result<DeltaSyncSummaryResult, String> {
    if manager
        .sync_in_flight
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Synchronization already in progress.".to_string());
    }
    let res = trigger_incremental_sync_inner(manager, peer_device_id, is_manual).await;
    manager.sync_in_flight.store(false, Ordering::SeqCst);
    res
}

async fn trigger_incremental_sync_inner(
    manager: &SyncManager,
    peer_device_id: Option<String>,
    is_manual: bool,
) -> Result<DeltaSyncSummaryResult, String> {
    let started_at = Utc::now().to_rfc3339();
    let (local_id, local_name, peer, last_pushed_seq, last_pulled_seq, local_latest_seq, local_changes) = {
        let guard = manager.db.lock().map_err(|e| e.to_string())?;
        let (lid, lname, _, _) = guard.local_device_identity().map_err(|e| e.to_string())?;
        let target_id = match peer_device_id {
            Some(id) => id,
            None => guard
                .list_sync_peers()
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|p| p.revoked_at.is_none() && p.peer_host.is_some())
                .map(|p| p.peer_device_id)
                .ok_or_else(|| "No active paired LAN server configured.".to_string())?,
        };
        let peer = guard
            .get_peer_credentials(&target_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Paired device not found.".to_string())?;
        if peer.revoked_at.is_some() {
            return Err("Paired device has been revoked.".to_string());
        }
        if !peer.initial_sync_completed {
            return Err("Complete the Initial Synchronization Wizard before incremental sync.".to_string());
        }
        let (pushed, pulled) = guard
            .get_peer_cursors(&peer.peer_device_id)
            .map_err(|e| e.to_string())?;
        let (latest_seq, changes) = guard
            .collect_delta_changes_since(&peer.peer_device_id, pushed)
            .map_err(|e| e.to_string())?;
        (lid, lname, peer, pushed, pulled, latest_seq, changes)
    };

    let host = peer
        .peer_host
        .as_deref()
        .ok_or_else(|| "Paired peer has no reachable LAN host (wait for client to connect).".to_string())?;
    let port = peer.peer_port.unwrap_or(DEFAULT_SYNC_PORT);
    let token = peer
        .auth_token_client
        .as_deref()
        .ok_or_else(|| "Server waits for paired mobile client to initiate LAN connection.".to_string())?;
    let valid_host = validate_lan_host(host)?;

    let pushed_count = local_changes.len();
    manager.set_live_state(
        Some("synchronizing"),
        Some("Synchronizing"),
        Some(&format!("Syncing {} local change(s) with {}...", pushed_count, peer.peer_name)),
        None,
    );

    let delta_req = DeltaSyncRequest {
        protocol_version: SYNC_PROTOCOL_VERSION,
        sender_device_id: local_id.clone(),
        sender_device_name: local_name.clone(),
        last_received_remote_seq: last_pulled_seq,
        sender_latest_seq: local_latest_seq,
        changes: local_changes,
    };

    let enc = encrypt_envelope(
        &peer.shared_secret_b64,
        SYNC_PROTOCOL_VERSION,
        &local_id,
        &peer.peer_device_id,
        "/api/sync/delta",
        &delta_req,
    )?;

    let url = format!("http://{}:{}/api/sync/delta", valid_host, port);
    let client = build_http_client()?;
    let sync_type = if is_manual {
        "incremental_manual"
    } else {
        "incremental_auto"
    };

    let resp = client
        .post(&url)
        .header("X-Device-Id", &local_id)
        .header("Authorization", format!("Bearer {}", token))
        .json(&enc)
        .send()
        .await
        .map_err(|e| {
            let msg = format!("Could not connect to {} ({}:{}): {}", peer.peer_name, valid_host, port, e);
            if is_manual {
                record_failed_history(
                    manager,
                    &started_at,
                    &local_id,
                    &local_name,
                    &peer.peer_device_id,
                    &peer.peer_name,
                    sync_type,
                    &msg,
                );
            }
            manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&msg));
            msg
        })?;

    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        let msg = "Device authorization revoked by computer. Pair again to resume sync.".to_string();
        record_failed_history(
            manager,
            &started_at,
            &local_id,
            &local_name,
            &peer.peer_device_id,
            &peer.peer_name,
            sync_type,
            &msg,
        );
        manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&msg));
        return Err(msg);
    }

    if !resp.status().is_success() {
        let err_txt = resp.text().await.unwrap_or_else(|_| "Delta sync rejected by server.".to_string());
        record_failed_history(
            manager,
            &started_at,
            &local_id,
            &local_name,
            &peer.peer_device_id,
            &peer.peer_name,
            sync_type,
            &err_txt,
        );
        manager.set_live_state(Some("failed"), Some("Synchronization failed"), None, Some(&err_txt));
        return Err(err_txt);
    }

    let enc_resp: EncryptedEnvelope = resp
        .json()
        .await
        .map_err(|e| format!("Invalid encrypted delta response: {}", e))?;
    let delta_resp: DeltaSyncResponse = {
        let mut guard = manager.replay_guard.lock().map_err(|e| e.to_string())?;
        decrypt_envelope(
            &peer.shared_secret_b64,
            &peer.peer_device_id,
            &local_id,
            "/api/sync/delta",
            &enc_resp,
            Some(&mut guard),
        )?
    };

    let outcome = {
        let mut guard = manager.db.lock().map_err(|e| e.to_string())?;
        let outcome = guard.apply_delta_changes(&peer.peer_device_id, &delta_resp.changes)?;
        let acked_local = delta_resp.ack_client_seq.max(last_pushed_seq);
        let status_str = if !outcome.conflicts.is_empty() {
            "resolving_conflicts"
        } else {
            "up_to_date"
        };
        let _ = guard.update_peer_cursors(
            &peer.peer_device_id,
            &peer.peer_name,
            acked_local,
            delta_resp.server_latest_seq,
            status_str,
        );
        let _ = guard.mark_pushed_and_prune_tombstones(acked_local);

        if is_manual
            || pushed_count > 0
            || outcome.added > 0
            || outcome.updated > 0
            || outcome.deleted > 0
            || !outcome.conflicts.is_empty()
        {
            let _ = guard.record_sync_history(&SyncHistoryEntry {
                id: format!("sh-{}", Uuid::new_v4().simple()),
                started_at: started_at.clone(),
                completed_at: Utc::now().to_rfc3339(),
                source_device_id: local_id.clone(),
                source_device_name: local_name.clone(),
                target_device_id: peer.peer_device_id.clone(),
                target_device_name: peer.peer_name.clone(),
                sync_type: sync_type.to_string(),
                added_count: outcome.added + delta_resp.applied_added,
                updated_count: outcome.updated + delta_resp.applied_updated,
                deleted_count: outcome.deleted + delta_resp.applied_deleted,
                resolved_conflicts: 0,
                status: "success".to_string(),
                error_message: None,
            });
        }
        outcome
    };

    if outcome.added > 0 || outcome.updated > 0 || outcome.deleted > 0 {
        let _ = manager.app.emit("notes-changed", ());
    }

    if !outcome.conflicts.is_empty() {
        manager.set_live_state(
            Some("resolving_conflicts"),
            Some("Resolving conflicts"),
            Some(&format!(
                "{} conflict(s) detected and preserved for your review.",
                outcome.conflicts.len()
            )),
            None,
        );
    } else {
        manager.set_live_state(Some("up_to_date"), Some("Up to date"), None, None);
    }

    Ok(DeltaSyncSummaryResult {
        peer_device_id: peer.peer_device_id,
        peer_name: peer.peer_name,
        pushed_count,
        pulled_added: outcome.added,
        pulled_updated: outcome.updated,
        pulled_deleted: outcome.deleted,
        conflicts_detected: outcome.conflicts.len(),
    })
}

/// Background auto-sync worker for Android (and any client-role device):
/// Triggers debounced incremental sync shortly after local edits AND polls periodically
/// while paired and initial synchronization has completed.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn start_mobile_auto_sync_loop(manager: Arc<SyncManager>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(12));
        let mut rx = manager.ws_tx.subscribe();
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                msg = rx.recv() => {
                    if msg.is_err() {
                        rx = manager.ws_tx.subscribe();
                    }
                    // Debounce rapid keystrokes before syncing over LAN
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                }
            }
            if !manager.auto_sync_enabled.load(Ordering::Relaxed) {
                continue;
            }
            let ready_peer = manager
                .db
                .lock()
                .ok()
                .and_then(|g| g.list_sync_peers().ok())
                .and_then(|peers| {
                    peers
                        .into_iter()
                        .find(|p| p.revoked_at.is_none() && p.initial_sync_completed && p.peer_host.is_some())
                });
            if let Some(peer) = ready_peer {
                let _ = trigger_incremental_sync(&manager, Some(peer.peer_device_id), false).await;
            }
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn record_failed_history(
    manager: &SyncManager,
    started_at: &str,
    source_id: &str,
    source_name: &str,
    target_id: &str,
    target_name: &str,
    sync_type: &str,
    error: &str,
) {
    if let Ok(guard) = manager.db.lock() {
        let _ = guard.record_sync_history(&SyncHistoryEntry {
            id: format!("sh-{}", Uuid::new_v4().simple()),
            started_at: started_at.to_string(),
            completed_at: Utc::now().to_rfc3339(),
            source_device_id: source_id.to_string(),
            source_device_name: source_name.to_string(),
            target_device_id: target_id.to_string(),
            target_device_name: target_name.to_string(),
            sync_type: sync_type.to_string(),
            added_count: 0,
            updated_count: 0,
            deleted_count: 0,
            resolved_conflicts: 0,
            status: "failed".to_string(),
            error_message: Some(error.to_string()),
        });
    }
}

/// Headless (AppHandle-free) background sync + scheduled reminder evaluation.
/// Invoked natively on Android by WorkManager (`BackgroundSyncWorker` -> JNI bridge) even when
/// the user has NOT manually opened the Smart Sticky Notes app (or after device reboot).
///
/// 1. Opens the private SQLite database at `db_path`.
/// 2. If background sync is enabled and a paired LAN server is configured & reachable, runs one
///    authenticated ChaCha20-Poly1305 incremental delta sync cycle with a short LAN timeout.
/// 3. Evaluates all due scheduled task reminders (weekday-specific, monthly, and daily tasks)
///    and marks them delivered in `reminder_deliveries` so Android posts each notification once.
#[allow(dead_code)]
pub async fn run_headless_background_sync_and_reminders(
    db_path: std::path::PathBuf,
) -> Result<crate::models::BackgroundSyncOutcome, String> {
    let mut db = Database::open_at_path(db_path).map_err(|e| e.to_string())?;
    let prefs = db.get_preferences().unwrap_or_default();

    let mut outcome = crate::models::BackgroundSyncOutcome {
        synced: false,
        sync_error: None,
        pushed_count: 0,
        pulled_added: 0,
        pulled_updated: 0,
        pulled_deleted: 0,
        reminders: Vec::new(),
    };

    if prefs.background_sync_enabled {
        let ready_peer = db
            .list_sync_peers()
            .ok()
            .and_then(|peers| {
                peers.into_iter().find(|p| {
                    p.revoked_at.is_none()
                        && p.initial_sync_completed
                        && p.peer_host.is_some()
                })
            });

        if let Some(peer_info) = ready_peer {
            match run_single_headless_delta(&mut db, &peer_info.peer_device_id).await {
                Ok((pushed, added, updated, deleted)) => {
                    outcome.synced = true;
                    outcome.pushed_count = pushed;
                    outcome.pulled_added = added;
                    outcome.pulled_updated = updated;
                    outcome.pulled_deleted = deleted;
                }
                Err(err) => {
                    // Graceful offline behavior: keep sync_error informational and still check local reminders
                    outcome.sync_error = Some(err);
                }
            }
        }
    }

    // Always evaluate due scheduled reminders (including any newly pulled tasks from PC!)
    outcome.reminders =
        crate::reminders::collect_and_mark_due_reminders(&db, chrono::Local::now())
            .unwrap_or_default();

    Ok(outcome)
}

#[allow(dead_code)]
async fn run_single_headless_delta(
    db: &mut Database,
    peer_device_id: &str,
) -> Result<(usize, usize, usize, usize), String> {
    let started_at = Utc::now().to_rfc3339();
    let (local_id, local_name, _, _) = db.local_device_identity().map_err(|e| e.to_string())?;
    let peer = db
        .get_peer_credentials(peer_device_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Paired device not found.".to_string())?;

    if peer.revoked_at.is_some() || !peer.initial_sync_completed {
        return Err("Peer not eligible for background delta sync.".to_string());
    }

    let host = peer
        .peer_host
        .as_deref()
        .ok_or_else(|| "Paired peer host unavailable.".to_string())?;
    let port = peer.peer_port.unwrap_or(DEFAULT_SYNC_PORT);
    let token = peer
        .auth_token_client
        .as_deref()
        .ok_or_else(|| "Missing client bearer token.".to_string())?;
    let valid_host = validate_lan_host(host)?;

    let (last_pushed_seq, last_pulled_seq) = db
        .get_peer_cursors(&peer.peer_device_id)
        .map_err(|e| e.to_string())?;
    let (local_latest_seq, local_changes) = db
        .collect_delta_changes_since(&peer.peer_device_id, last_pushed_seq)
        .map_err(|e| e.to_string())?;
    let pushed_count = local_changes.len();

    let delta_req = DeltaSyncRequest {
        protocol_version: SYNC_PROTOCOL_VERSION,
        sender_device_id: local_id.clone(),
        sender_device_name: local_name.clone(),
        last_received_remote_seq: last_pulled_seq,
        sender_latest_seq: local_latest_seq,
        changes: local_changes,
    };

    let enc = encrypt_envelope(
        &peer.shared_secret_b64,
        SYNC_PROTOCOL_VERSION,
        &local_id,
        &peer.peer_device_id,
        "/api/sync/delta",
        &delta_req,
    )?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let url = format!("http://{}:{}/api/sync/delta", valid_host, port);
    let resp = client
        .post(&url)
        .header("X-Device-Id", &local_id)
        .header("Authorization", format!("Bearer {}", token))
        .json(&enc)
        .send()
        .await
        .map_err(|e| format!("LAN server unreachable in background: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Background sync HTTP status {}", resp.status()));
    }

    let enc_resp: EncryptedEnvelope = resp
        .json()
        .await
        .map_err(|e| format!("Invalid background sync response: {}", e))?;
    let delta_resp: DeltaSyncResponse = decrypt_envelope(
        &peer.shared_secret_b64,
        &peer.peer_device_id,
        &local_id,
        "/api/sync/delta",
        &enc_resp,
        None,
    )?;

    let apply_outcome = db.apply_delta_changes(&peer.peer_device_id, &delta_resp.changes)?;
    let acked_local = delta_resp.ack_client_seq.max(last_pushed_seq);
    let status_str = if !apply_outcome.conflicts.is_empty() {
        "resolving_conflicts"
    } else {
        "up_to_date"
    };
    let _ = db.update_peer_cursors(
        &peer.peer_device_id,
        &peer.peer_name,
        acked_local,
        delta_resp.server_latest_seq,
        status_str,
    );
    let _ = db.mark_pushed_and_prune_tombstones(acked_local);

    if pushed_count > 0
        || apply_outcome.added > 0
        || apply_outcome.updated > 0
        || apply_outcome.deleted > 0
        || !apply_outcome.conflicts.is_empty()
    {
        let _ = db.record_sync_history(&SyncHistoryEntry {
            id: format!("sh-{}", Uuid::new_v4().simple()),
            started_at,
            completed_at: Utc::now().to_rfc3339(),
            source_device_id: local_id,
            source_device_name: local_name,
            target_device_id: peer.peer_device_id,
            target_device_name: peer.peer_name,
            sync_type: "incremental_background".to_string(),
            added_count: apply_outcome.added + delta_resp.applied_added,
            updated_count: apply_outcome.updated + delta_resp.applied_updated,
            deleted_count: apply_outcome.deleted + delta_resp.applied_deleted,
            resolved_conflicts: 0,
            status: "success".to_string(),
            error_message: None,
        });
    }

    Ok((
        pushed_count,
        apply_outcome.added,
        apply_outcome.updated,
        apply_outcome.deleted,
    ))
}


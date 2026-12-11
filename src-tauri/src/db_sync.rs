use crate::db::{next_change_seq_on_conn, record_sync_tombstone_on_conn, record_sync_upsert_on_conn, Database};
use crate::models::{CompletionRecord, StickyNote, TaskItem};
use crate::recurrence::{decode_schedule_days, encode_schedule_days};
use crate::sync::{
    notes_content_equal, tasks_content_equal, validate_dataset_snapshot, ConflictResolutionChoice,
    DeltaApplyOutcome, InitialSyncStrategy, ManualMergeFields, PersistedSyncConflict,
    ResolvedInitialDataset, StoredPeerCredentials, SyncBackupInfo, SyncChangeEnvelope,
    SyncDatasetSnapshot, SyncEntityMeta, SyncHistoryEntry, SyncPeerInfo, SyncStatusSummary,
    SYNC_PROTOCOL_VERSION,
};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

impl Database {
    pub fn local_device_id(&self) -> String {
        self.device_id.clone()
    }

    pub fn local_device_identity(&self) -> Result<(String, String, String, String)> {
        self.conn.query_row(
            "SELECT device_id, device_name, platform, role FROM sync_device LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
    }

    pub fn latest_change_seq(&self) -> Result<i64> {
        self.conn.query_row(
            "SELECT COALESCE(MAX(change_seq), 0) FROM sync_metadata",
            [],
            |row| row.get(0),
        )
    }

    pub fn build_sync_status_summary(
        &self,
        live_state: Option<&str>,
        live_state_label: Option<&str>,
        live_progress: Option<String>,
        live_error: Option<String>,
        server_host: Option<String>,
        server_port: Option<u16>,
        auto_sync_enabled: bool,
    ) -> Result<SyncStatusSummary> {
        let (device_id, device_name, platform, role, protocol_version): (
            String,
            String,
            String,
            String,
            i32,
        ) = self.conn.query_row(
            "SELECT device_id, device_name, platform, role, protocol_version
             FROM sync_device LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )?;

        let tracked_entities: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sync_metadata WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )?;
        let tombstone_count: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sync_metadata WHERE deleted_at IS NOT NULL",
            [],
            |row| row.get(0),
        )?;
        let latest_change_seq = self.latest_change_seq()?;
        let unresolved_conflicts: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sync_conflicts WHERE resolved_at IS NULL",
            [],
            |row| row.get(0),
        )?;

        let peers = self.list_sync_peers()?;
        let active_peer = peers.iter().find(|p| p.revoked_at.is_none());

        let (paired_peer_id, paired_peer_name, paired_peer_host, paired_peer_port, initial_sync_completed, last_sync_at, pending_changes) =
            if let Some(p) = active_peer {
                (
                    Some(p.peer_device_id.clone()),
                    Some(p.peer_name.clone()),
                    p.peer_host.clone(),
                    p.peer_port,
                    p.initial_sync_completed,
                    p.last_sync_at.clone(),
                    p.pending_changes,
                )
            } else {
                (None, None, None, None, false, None, tracked_entities.max(0) as usize)
            };

        let (default_state, default_label, default_conn) = if active_peer.is_none() {
            if role == "server" && server_port.is_some() {
                ("disconnected", "Disconnected", "Ready to pair on LAN")
            } else {
                ("disconnected", "Disconnected", "Not paired")
            }
        } else if unresolved_conflicts > 0 {
            ("resolving_conflicts", "Resolving conflicts", "Paired")
        } else if !initial_sync_completed {
            ("paired", "Paired", "Paired · Initial sync required")
        } else if pending_changes > 0 {
            ("pending_changes", "Pending changes", "Paired")
        } else {
            ("up_to_date", "Up to date", "Paired")
        };

        let final_state = live_state.unwrap_or(default_state).to_string();
        let final_label = live_state_label.unwrap_or(default_label).to_string();
        let connection_status = if active_peer.is_some() {
            if final_state == "failed" {
                "Connection error".to_string()
            } else if final_state == "synchronizing" {
                "Synchronizing".to_string()
            } else if final_state == "connecting" {
                "Connecting".to_string()
            } else {
                default_conn.to_string()
            }
        } else if final_state == "waiting_authorization" {
            "Waiting for authorization".to_string()
        } else {
            default_conn.to_string()
        };

        Ok(SyncStatusSummary {
            protocol_implemented: true,
            state: final_state,
            state_label: final_label,
            connection_status,
            progress_message: live_progress,
            last_error: live_error,
            device_id,
            device_name,
            platform,
            role,
            paired_peer_id,
            paired_peer_name,
            paired_peer_host,
            paired_peer_port,
            initial_sync_completed,
            last_sync_at,
            tracked_entities: tracked_entities.max(0) as usize,
            tombstone_count: tombstone_count.max(0) as usize,
            latest_change_seq,
            pending_changes,
            conflict_count: unresolved_conflicts.max(0) as usize,
            protocol_version,
            server_host,
            server_port,
            auto_sync_enabled,
            peers,
        })
    }

    // ========================================================================
    // Paired Device Management & Revocation
    // ========================================================================

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_sync_peer(
        &self,
        peer_device_id: &str,
        peer_name: &str,
        peer_platform: &str,
        peer_role: &str,
        peer_host: Option<&str>,
        peer_port: Option<u16>,
        shared_secret_b64: &str,
        auth_token_hash: &str,
        auth_token_client: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO sync_peers (
                peer_device_id, peer_name, peer_platform, peer_role,
                peer_host, peer_port, shared_secret_b64, auth_token_hash, auth_token_client,
                initial_sync_completed, initial_sync_strategy, paired_at, revoked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, ?10, NULL)
             ON CONFLICT(peer_device_id) DO UPDATE SET
                peer_name = excluded.peer_name,
                peer_platform = excluded.peer_platform,
                peer_role = excluded.peer_role,
                peer_host = COALESCE(excluded.peer_host, sync_peers.peer_host),
                peer_port = COALESCE(excluded.peer_port, sync_peers.peer_port),
                shared_secret_b64 = excluded.shared_secret_b64,
                auth_token_hash = excluded.auth_token_hash,
                auth_token_client = excluded.auth_token_client,
                paired_at = excluded.paired_at,
                revoked_at = NULL",
            params![
                peer_device_id,
                peer_name,
                peer_platform,
                peer_role,
                peer_host,
                peer_port.map(|p| p as i64),
                shared_secret_b64,
                auth_token_hash,
                auth_token_client,
                now
            ],
        )?;

        self.conn.execute(
            "INSERT INTO sync_cursors (
                peer_device_id, peer_name, last_pushed_seq, last_pulled_cursor, last_sync_at, last_sync_status, conflict_count
             ) VALUES (?1, ?2, 0, '0', NULL, 'paired', 0)
             ON CONFLICT(peer_device_id) DO UPDATE SET
                peer_name = excluded.peer_name",
            params![peer_device_id, peer_name],
        )?;

        // Keep legacy single-peer columns on sync_device in sync
        let _ = self.conn.execute(
            "UPDATE sync_device
             SET paired_peer_id = ?1, paired_peer_name = ?2, paired_peer_host = ?3
             WHERE device_id = ?4",
            params![peer_device_id, peer_name, peer_host, self.device_id],
        );

        Ok(())
    }

    pub fn get_peer_credentials(&self, peer_device_id: &str) -> Result<Option<StoredPeerCredentials>> {
        self.conn
            .query_row(
                "SELECT peer_device_id, peer_name, peer_platform, peer_role,
                        peer_host, peer_port, shared_secret_b64, auth_token_hash, auth_token_client,
                        initial_sync_completed, initial_sync_strategy, revoked_at
                 FROM sync_peers
                 WHERE peer_device_id = ?1",
                params![peer_device_id],
                |row| {
                    Ok(StoredPeerCredentials {
                        peer_device_id: row.get(0)?,
                        peer_name: row.get(1)?,
                        peer_platform: row.get(2)?,
                        peer_role: row.get(3)?,
                        peer_host: row.get(4)?,
                        peer_port: row.get::<_, Option<i64>>(5)?.map(|p| p as u16),
                        shared_secret_b64: row.get(6)?,
                        auth_token_hash: row.get(7)?,
                        auth_token_client: row.get(8)?,
                        initial_sync_completed: row.get::<_, i32>(9)? != 0,
                        initial_sync_strategy: row.get(10)?,
                        revoked_at: row.get(11)?,
                    })
                },
            )
            .optional()
    }

    pub fn list_sync_peers(&self) -> Result<Vec<SyncPeerInfo>> {
        let mut stmt = self.conn.prepare(
            "SELECT p.peer_device_id, p.peer_name, p.peer_platform, p.peer_role,
                    p.peer_host, p.peer_port, p.initial_sync_completed, p.initial_sync_strategy,
                    p.paired_at, p.revoked_at,
                    c.last_sync_at, COALESCE(c.last_sync_status, 'paired'), COALESCE(c.last_pushed_seq, 0)
             FROM sync_peers p
             LEFT JOIN sync_cursors c ON c.peer_device_id = p.peer_device_id
             ORDER BY p.revoked_at IS NOT NULL ASC, p.paired_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                let peer_id: String = row.get(0)?;
                let last_pushed_seq: i64 = row.get(12)?;
                Ok((
                    SyncPeerInfo {
                        peer_device_id: peer_id,
                        peer_name: row.get(1)?,
                        peer_platform: row.get(2)?,
                        peer_role: row.get(3)?,
                        peer_host: row.get(4)?,
                        peer_port: row.get::<_, Option<i64>>(5)?.map(|p| p as u16),
                        initial_sync_completed: row.get::<_, i32>(6)? != 0,
                        initial_sync_strategy: row.get(7)?,
                        paired_at: row.get(8)?,
                        revoked_at: row.get(9)?,
                        last_sync_at: row.get(10)?,
                        last_sync_status: row.get(11)?,
                        pending_changes: 0,
                    },
                    last_pushed_seq,
                ))
            })?
            .collect::<Result<Vec<_>>>()?;

        let mut out = Vec::with_capacity(rows.len());
        for (mut peer, last_pushed_seq) in rows {
            let pending: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM sync_metadata
                 WHERE change_seq > ?1 AND origin_device_id != ?2",
                params![last_pushed_seq, peer.peer_device_id],
                |row| row.get(0),
            )?;
            peer.pending_changes = pending.max(0) as usize;
            out.push(peer);
        }
        Ok(out)
    }

    pub fn revoke_sync_peer(&self, peer_device_id: &str) -> Result<bool> {
        let now = Utc::now().to_rfc3339();
        let changed = self.conn.execute(
            "UPDATE sync_peers
             SET revoked_at = ?1,
                 shared_secret_b64 = '',
                 auth_token_hash = '',
                 auth_token_client = NULL
             WHERE peer_device_id = ?2 AND revoked_at IS NULL",
            params![now, peer_device_id],
        )?;
        let _ = self.conn.execute(
            "UPDATE sync_cursors SET last_sync_status = 'revoked' WHERE peer_device_id = ?1",
            params![peer_device_id],
        );
        let _ = self.conn.execute(
            "UPDATE sync_device
             SET paired_peer_id = NULL, paired_peer_name = NULL, paired_peer_host = NULL
             WHERE paired_peer_id = ?1",
            params![peer_device_id],
        );
        Ok(changed > 0)
    }

    pub fn get_peer_cursors(&self, peer_device_id: &str) -> Result<(i64, i64)> {
        let row: Option<(i64, Option<String>)> = self
            .conn
            .query_row(
                "SELECT last_pushed_seq, last_pulled_cursor FROM sync_cursors WHERE peer_device_id = ?1",
                params![peer_device_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (pushed, pulled_str) = row.unwrap_or((0, None));
        let pulled = pulled_str
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        Ok((pushed, pulled))
    }

    pub fn update_peer_cursors(
        &self,
        peer_device_id: &str,
        peer_name: &str,
        last_pushed_seq: i64,
        last_pulled_seq: i64,
        status: &str,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        let conflicts: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sync_conflicts WHERE peer_device_id = ?1 AND resolved_at IS NULL",
            params![peer_device_id],
            |row| row.get(0),
        )?;
        self.conn.execute(
            "INSERT INTO sync_cursors (
                peer_device_id, peer_name, last_pushed_seq, last_pulled_cursor,
                last_sync_at, last_sync_status, conflict_count
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(peer_device_id) DO UPDATE SET
                peer_name = excluded.peer_name,
                last_pushed_seq = MAX(sync_cursors.last_pushed_seq, excluded.last_pushed_seq),
                last_pulled_cursor = excluded.last_pulled_cursor,
                last_sync_at = excluded.last_sync_at,
                last_sync_status = excluded.last_sync_status,
                conflict_count = excluded.conflict_count",
            params![
                peer_device_id,
                peer_name,
                last_pushed_seq,
                last_pulled_seq.to_string(),
                now,
                status,
                conflicts
            ],
        )?;
        Ok(())
    }

    // ========================================================================
    // Recoverable Pre-Sync SQLite Backups (Section 7)
    // ========================================================================

    fn backup_dir(&self) -> PathBuf {
        let parent = self
            .path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        parent.join("sync-backups")
    }

    /// Creates a consistent, standalone recoverable SQLite database backup using `VACUUM INTO`.
    pub fn create_sync_backup(&self, reason: &str) -> Result<SyncBackupInfo> {
        let dir = self.backup_dir();
        let _ = fs::create_dir_all(&dir);

        let id = format!("bkp-{}", Uuid::new_v4().simple());
        let stamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let filename = format!("notes-backup-{}-{}.db", stamp, &id[4..12]);
        let target_path = dir.join(filename);
        let target_str = target_path.to_string_lossy().to_string();

        // VACUUM INTO writes a clean, self-contained SQLite file including WAL changes
        self.conn
            .execute("VACUUM INTO ?1", params![target_str])?;

        let size_bytes = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
        let now = Utc::now().to_rfc3339();
        self.conn.execute(
            "INSERT INTO sync_backups (id, file_path, reason, created_at, size_bytes)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, target_str, reason, now, size_bytes as i64],
        )?;

        Ok(SyncBackupInfo {
            id,
            file_path: target_str,
            reason: reason.to_string(),
            created_at: now,
            size_bytes,
        })
    }

    pub fn list_sync_backups(&self) -> Result<Vec<SyncBackupInfo>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, file_path, reason, created_at, size_bytes
             FROM sync_backups
             ORDER BY created_at DESC
             LIMIT 20",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(SyncBackupInfo {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    reason: row.get(2)?,
                    created_at: row.get(3)?,
                    size_bytes: row.get::<_, i64>(4)?.max(0) as u64,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Restores user notes, tasks, recurring history, and sync metadata from a recorded backup
    /// inside an atomic SQLite transaction, preserving app settings and paired device config.
    pub fn restore_sync_backup(&mut self, backup_id: &str) -> std::result::Result<(), String> {
        let file_path: String = self
            .conn
            .query_row(
                "SELECT file_path FROM sync_backups WHERE id = ?1",
                params![backup_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Selected backup record was not found.".to_string())?;

        // Strictly verify the backup file resides inside `<db_dir>/sync-backups/`
        let allowed_dir = fs::canonicalize(self.backup_dir())
            .map_err(|_| "Backup directory does not exist.".to_string())?;
        let candidate = fs::canonicalize(&file_path)
            .map_err(|_| "Backup file is missing on disk.".to_string())?;
        if !candidate.starts_with(&allowed_dir) {
            return Err("Backup path rejected: outside managed backup directory.".to_string());
        }

        let bkp_conn = Connection::open(&candidate)
            .map_err(|e| format!("Failed to open backup database: {}", e))?;

        let notes = read_notes_from_conn(&bkp_conn).map_err(|e| e.to_string())?;
        let tasks = read_tasks_from_conn(&bkp_conn).map_err(|e| e.to_string())?;
        let completions = read_completions_from_conn(&bkp_conn).map_err(|e| e.to_string())?;
        let metadata = read_metadata_from_conn(&bkp_conn).map_err(|e| e.to_string())?;
        drop(bkp_conn);

        let now = Utc::now().to_rfc3339();
        let tx = self.conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM undo_history", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM task_completions", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM tasks", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM notes", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sync_metadata", [])
            .map_err(|e| e.to_string())?;

        for note in &notes {
            insert_note_on_tx(&tx, note).map_err(|e| e.to_string())?;
        }
        for task in &tasks {
            insert_task_on_tx(&tx, task).map_err(|e| e.to_string())?;
        }
        for cmp in &completions {
            insert_completion_on_tx(&tx, cmp).map_err(|e| e.to_string())?;
        }

        if metadata.is_empty() {
            let mut seq = 1i64;
            for n in &notes {
                tx.execute(
                    "INSERT INTO sync_metadata (entity_type, entity_id, version, last_synced_version, origin_device_id, updated_at, deleted_at, change_seq)
                     VALUES ('note', ?1, 1, 0, ?2, ?3, NULL, ?4)",
                    params![n.id, self.device_id, now, seq],
                ).map_err(|e| e.to_string())?;
                seq += 1;
            }
            for t in &tasks {
                tx.execute(
                    "INSERT INTO sync_metadata (entity_type, entity_id, version, last_synced_version, origin_device_id, updated_at, deleted_at, change_seq)
                     VALUES ('task', ?1, 1, 0, ?2, ?3, NULL, ?4)",
                    params![t.id, self.device_id, now, seq],
                ).map_err(|e| e.to_string())?;
                seq += 1;
            }
            for c in &completions {
                tx.execute(
                    "INSERT INTO sync_metadata (entity_type, entity_id, version, last_synced_version, origin_device_id, updated_at, deleted_at, change_seq)
                     VALUES ('completion', ?1, 1, 0, ?2, ?3, NULL, ?4)",
                    params![c.id, self.device_id, now, seq],
                ).map_err(|e| e.to_string())?;
                seq += 1;
            }
        } else {
            for m in &metadata {
                tx.execute(
                    "INSERT INTO sync_metadata (entity_type, entity_id, version, last_synced_version, origin_device_id, updated_at, deleted_at, change_seq)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        m.entity_type,
                        m.entity_id,
                        m.version,
                        m.last_synced_version,
                        m.origin_device_id,
                        m.updated_at,
                        m.deleted_at,
                        m.change_seq
                    ],
                )
                .map_err(|e| e.to_string())?;
            }
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    // ========================================================================
    // Read-Only Snapshot Export & Atomic Initial Sync Commit
    // ========================================================================

    pub fn export_sync_snapshot(&self) -> Result<SyncDatasetSnapshot> {
        let (device_id, device_name, platform, _role) = self.local_device_identity()?;
        let notes = read_notes_from_conn(&self.conn)?;
        let tasks = read_tasks_from_conn(&self.conn)?;
        let completions = read_completions_from_conn(&self.conn)?;
        let metadata = read_metadata_from_conn(&self.conn)?;
        let latest_change_seq = self.latest_change_seq()?;

        Ok(SyncDatasetSnapshot {
            protocol_version: SYNC_PROTOCOL_VERSION,
            device_id,
            device_name,
            platform,
            generated_at: Utc::now().to_rfc3339(),
            latest_change_seq,
            notes,
            tasks,
            completions,
            metadata,
        })
    }

    /// Atomically applies a validated `ResolvedInitialDataset` inside a single SQLite transaction.
    /// Preserves local app settings, paired device credentials, and existing desktop window geometry.
    pub fn apply_resolved_initial_dataset(
        &mut self,
        dataset: &ResolvedInitialDataset,
        peer_device_id: &str,
        peer_name: &str,
        remote_latest_seq: i64,
    ) -> std::result::Result<i64, String> {
        // Validate dataset integrity BEFORE touching any table
        let validation_snapshot = SyncDatasetSnapshot {
            protocol_version: SYNC_PROTOCOL_VERSION,
            device_id: peer_device_id.to_string(),
            device_name: peer_name.to_string(),
            platform: "peer".to_string(),
            generated_at: Utc::now().to_rfc3339(),
            latest_change_seq: remote_latest_seq,
            notes: dataset.notes.clone(),
            tasks: dataset.tasks.clone(),
            completions: dataset.completions.clone(),
            metadata: dataset.metadata.clone(),
        };
        validate_dataset_snapshot(&validation_snapshot)?;

        // Preserve local desktop window placement for notes that already existed locally
        let existing_geom: HashMap<String, (i32, i32, i32, i32, bool, bool, bool, f64)> =
            read_notes_from_conn(&self.conn)
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|n| {
                    (
                        n.id,
                        (
                            n.x,
                            n.y,
                            n.width,
                            n.height,
                            n.is_shaded,
                            n.is_hidden,
                            n.always_on_top,
                            n.opacity,
                        ),
                    )
                })
                .collect();

        let tx = self.conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM undo_history", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM task_completions", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM tasks", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM notes", [])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sync_metadata", [])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE sync_conflicts SET resolved_at = ?1, resolution = 'initial_sync'
             WHERE peer_device_id = ?2 AND resolved_at IS NULL",
            params![Utc::now().to_rfc3339(), peer_device_id],
        )
        .map_err(|e| e.to_string())?;

        for note in &dataset.notes {
            let mut n = note.clone();
            if let Some(&(x, y, w, h, shaded, hidden, on_top, opacity)) = existing_geom.get(&n.id) {
                n.x = x;
                n.y = y;
                n.width = w;
                n.height = h;
                n.is_shaded = shaded;
                n.is_hidden = hidden;
                n.always_on_top = on_top;
                n.opacity = opacity;
            }
            insert_note_on_tx(&tx, &n).map_err(|e| e.to_string())?;
        }
        for task in &dataset.tasks {
            insert_task_on_tx(&tx, task).map_err(|e| e.to_string())?;
        }
        for cmp in &dataset.completions {
            insert_completion_on_tx(&tx, cmp).map_err(|e| e.to_string())?;
        }

        let mut max_seq = 0i64;
        for m in &dataset.metadata {
            max_seq = max_seq.max(m.change_seq);
            tx.execute(
                "INSERT INTO sync_metadata (
                    entity_type, entity_id, version, last_synced_version,
                    origin_device_id, updated_at, deleted_at, change_seq
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    m.entity_type,
                    m.entity_id,
                    m.version,
                    m.version, // synced! prevents infinite echo on first incremental sync
                    m.origin_device_id,
                    m.updated_at,
                    m.deleted_at,
                    m.change_seq
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        tx.execute(
            "UPDATE sync_peers
             SET initial_sync_completed = 1, initial_sync_strategy = ?1
             WHERE peer_device_id = ?2",
            params![dataset.strategy.as_str(), peer_device_id],
        )
        .map_err(|e| e.to_string())?;

        let now = Utc::now().to_rfc3339();
        tx.execute(
            "INSERT INTO sync_cursors (
                peer_device_id, peer_name, last_pushed_seq, last_pulled_cursor,
                last_sync_at, last_sync_status, conflict_count
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'up_to_date', 0)
             ON CONFLICT(peer_device_id) DO UPDATE SET
                peer_name = excluded.peer_name,
                last_pushed_seq = excluded.last_pushed_seq,
                last_pulled_cursor = excluded.last_pulled_cursor,
                last_sync_at = excluded.last_sync_at,
                last_sync_status = 'up_to_date',
                conflict_count = 0",
            params![
                peer_device_id,
                peer_name,
                max_seq,
                remote_latest_seq.to_string(),
                now
            ],
        )
        .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(max_seq)
    }

    // ========================================================================
    // Incremental Bidirectional Delta Sync (No Loops, Atomic, Conflict-Safe)
    // ========================================================================

    /// Collects incremental local changes (including tombstones) newer than `since_seq`,
    /// excluding records whose `origin_device_id == peer_device_id` to prevent sync loops.
    pub fn collect_delta_changes_since(
        &self,
        peer_device_id: &str,
        since_seq: i64,
    ) -> Result<(i64, Vec<SyncChangeEnvelope>)> {
        let latest = self.latest_change_seq()?;
        let mut stmt = self.conn.prepare(
            "SELECT entity_type, entity_id, version, last_synced_version,
                    origin_device_id, updated_at, deleted_at, change_seq
             FROM sync_metadata
             WHERE change_seq > ?1 AND origin_device_id != ?2
             ORDER BY change_seq ASC",
        )?;
        let metas = stmt
            .query_map(params![since_seq, peer_device_id], map_meta_row)?
            .collect::<Result<Vec<_>>>()?;

        let mut envelopes = Vec::with_capacity(metas.len());
        for m in metas {
            let payload = if m.deleted_at.is_some() {
                None
            } else {
                match m.entity_type.as_str() {
                    "note" => self
                        .get_note(&m.entity_id)?
                        .and_then(|n| serde_json::to_value(n).ok()),
                    "task" => read_single_task(&self.conn, &m.entity_id)?
                        .and_then(|t| serde_json::to_value(t).ok()),
                    "completion" => read_single_completion(&self.conn, &m.entity_id)?
                        .and_then(|c| serde_json::to_value(c).ok()),
                    _ => None,
                }
            };

            // Skip stale live metadata if entity row is missing (defensive safety)
            if m.deleted_at.is_none() && payload.is_none() {
                continue;
            }

            envelopes.push(SyncChangeEnvelope {
                entity_type: m.entity_type,
                entity_id: m.entity_id,
                version: m.version,
                origin_device_id: m.origin_device_id,
                updated_at: m.updated_at,
                deleted_at: m.deleted_at,
                change_seq: m.change_seq,
                payload,
            });
        }

        Ok((latest, envelopes))
    }

    /// Applies incoming incremental changes from `peer_device_id` inside one atomic SQLite transaction.
    /// - Fast-forwards clean remote edits & deletes without bumping local dirty state.
    /// - Detects independent conflicting edits (or edit-vs-delete) and persists them into `sync_conflicts`
    ///   without silently overwriting user content.
    pub fn apply_delta_changes(
        &mut self,
        peer_device_id: &str,
        changes: &[SyncChangeEnvelope],
    ) -> std::result::Result<DeltaApplyOutcome, String> {
        if changes.is_empty() {
            return Ok(DeltaApplyOutcome {
                added: 0,
                updated: 0,
                deleted: 0,
                conflicts: Vec::new(),
            });
        }

        // Order changes to satisfy foreign-key constraints cleanly:
        // 1) note upserts, 2) task upserts, 3) completion upserts,
        // 4) completion tombstones, 5) task tombstones, 6) note tombstones.
        let mut ordered: Vec<&SyncChangeEnvelope> = changes.iter().collect();
        ordered.sort_by_key(|c| {
            let is_del = c.deleted_at.is_some();
            match (is_del, c.entity_type.as_str()) {
                (false, "note") => 0,
                (false, "task") => 1,
                (false, "completion") => 2,
                (true, "completion") => 3,
                (true, "task") => 4,
                (true, "note") => 5,
                _ => 6,
            }
        });

        let now = Utc::now().to_rfc3339();
        let tx = self.conn.transaction().map_err(|e| e.to_string())?;
        let mut added = 0usize;
        let mut updated = 0usize;
        let mut deleted = 0usize;
        let mut conflicts: Vec<PersistedSyncConflict> = Vec::new();

        for change in ordered {
            let local_meta: Option<SyncEntityMeta> = tx
                .query_row(
                    "SELECT entity_type, entity_id, version, last_synced_version,
                            origin_device_id, updated_at, deleted_at, change_seq
                     FROM sync_metadata
                     WHERE entity_type = ?1 AND entity_id = ?2",
                    params![change.entity_type, change.entity_id],
                    map_meta_row,
                )
                .optional()
                .map_err(|e| e.to_string())?;

            let local_dirty = local_meta
                .as_ref()
                .map(|m| m.version > m.last_synced_version)
                .unwrap_or(false);

            match change.entity_type.as_str() {
                "note" => {
                    let local_note = read_single_note(&tx, &change.entity_id).map_err(|e| e.to_string())?;
                    if let Some(ref deleted_at) = change.deleted_at {
                        if let Some(ref ln) = local_note {
                            if local_dirty {
                                let conflict = persist_conflict_on_tx(
                                    &tx,
                                    peer_device_id,
                                    "note",
                                    &change.entity_id,
                                    &ln.title,
                                    &serde_json::to_string(ln).unwrap_or_default(),
                                    &serde_json::json!({ "deleted": true, "deletedAt": deleted_at }).to_string(),
                                    &serde_json::to_string(&local_meta).unwrap_or_default(),
                                    &serde_json::to_string(change).unwrap_or_default(),
                                    &now,
                                )?;
                                conflicts.push(conflict);
                            } else {
                                tx.execute("DELETE FROM notes WHERE id = ?1", params![change.entity_id])
                                    .map_err(|e| e.to_string())?;
                                write_synced_meta_on_tx(
                                    &tx,
                                    "note",
                                    &change.entity_id,
                                    change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(0)),
                                    &change.origin_device_id,
                                    deleted_at,
                                    Some(deleted_at),
                                )?;
                                deleted += 1;
                            }
                        } else {
                            write_synced_meta_on_tx(
                                &tx,
                                "note",
                                &change.entity_id,
                                change.version,
                                &change.origin_device_id,
                                deleted_at,
                                Some(deleted_at),
                            )?;
                        }
                    } else if let Some(ref payload) = change.payload {
                        let remote_note: StickyNote = serde_json::from_value(payload.clone())
                            .map_err(|e| format!("Invalid remote note payload: {}", e))?;
                        if remote_note.id != change.entity_id {
                            return Err("Remote note payload UUID does not match envelope.".to_string());
                        }
                        match local_note {
                            None => {
                                // Check if locally deleted while remote edited -> conflict
                                if local_dirty && local_meta.as_ref().and_then(|m| m.deleted_at.as_ref()).is_some() {
                                    let conflict = persist_conflict_on_tx(
                                        &tx,
                                        peer_device_id,
                                        "note",
                                        &change.entity_id,
                                        &remote_note.title,
                                        &serde_json::json!({
                                            "deleted": true,
                                            "deletedAt": local_meta.as_ref().and_then(|m| m.deleted_at.clone())
                                        }).to_string(),
                                        &serde_json::to_string(&remote_note).unwrap_or_default(),
                                        &serde_json::to_string(&local_meta).unwrap_or_default(),
                                        &serde_json::to_string(change).unwrap_or_default(),
                                        &now,
                                    )?;
                                    conflicts.push(conflict);
                                } else {
                                    insert_note_on_tx(&tx, &remote_note).map_err(|e| e.to_string())?;
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "note",
                                        &remote_note.id,
                                        change.version,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                    added += 1;
                                }
                            }
                            Some(ln) => {
                                if notes_content_equal(&ln, &remote_note) {
                                    let ver = change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(1));
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "note",
                                        &ln.id,
                                        ver,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                } else if local_dirty {
                                    let conflict = persist_conflict_on_tx(
                                        &tx,
                                        peer_device_id,
                                        "note",
                                        &ln.id,
                                        &ln.title,
                                        &serde_json::to_string(&ln).unwrap_or_default(),
                                        &serde_json::to_string(&remote_note).unwrap_or_default(),
                                        &serde_json::to_string(&local_meta).unwrap_or_default(),
                                        &serde_json::to_string(change).unwrap_or_default(),
                                        &now,
                                    )?;
                                    conflicts.push(conflict);
                                } else {
                                    // Preserve local desktop window coordinates & flags
                                    let mut merged = remote_note.clone();
                                    merged.x = ln.x;
                                    merged.y = ln.y;
                                    merged.width = ln.width;
                                    merged.height = ln.height;
                                    merged.is_shaded = ln.is_shaded;
                                    merged.is_hidden = ln.is_hidden;
                                    merged.always_on_top = ln.always_on_top;
                                    merged.opacity = ln.opacity;
                                    upsert_note_on_tx(&tx, &merged).map_err(|e| e.to_string())?;
                                    let ver = change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(1));
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "note",
                                        &merged.id,
                                        ver,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                    updated += 1;
                                }
                            }
                        }
                    }
                }
                "task" => {
                    let local_task = read_single_task(&tx, &change.entity_id).map_err(|e| e.to_string())?;
                    if let Some(ref deleted_at) = change.deleted_at {
                        if let Some(ref lt) = local_task {
                            if local_dirty {
                                let conflict = persist_conflict_on_tx(
                                    &tx,
                                    peer_device_id,
                                    "task",
                                    &change.entity_id,
                                    &lt.title,
                                    &serde_json::to_string(lt).unwrap_or_default(),
                                    &serde_json::json!({ "deleted": true, "deletedAt": deleted_at }).to_string(),
                                    &serde_json::to_string(&local_meta).unwrap_or_default(),
                                    &serde_json::to_string(change).unwrap_or_default(),
                                    &now,
                                )?;
                                conflicts.push(conflict);
                            } else {
                                tx.execute("DELETE FROM tasks WHERE id = ?1", params![change.entity_id])
                                    .map_err(|e| e.to_string())?;
                                write_synced_meta_on_tx(
                                    &tx,
                                    "task",
                                    &change.entity_id,
                                    change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(0)),
                                    &change.origin_device_id,
                                    deleted_at,
                                    Some(deleted_at),
                                )?;
                                deleted += 1;
                            }
                        } else {
                            write_synced_meta_on_tx(
                                &tx,
                                "task",
                                &change.entity_id,
                                change.version,
                                &change.origin_device_id,
                                deleted_at,
                                Some(deleted_at),
                            )?;
                        }
                    } else if let Some(ref payload) = change.payload {
                        let remote_task: TaskItem = serde_json::from_value(payload.clone())
                            .map_err(|e| format!("Invalid remote task payload: {}", e))?;
                        // Verify parent note exists before inserting
                        let parent_exists = read_single_note(&tx, &remote_task.note_id)
                            .map_err(|e| e.to_string())?
                            .is_some();
                        if !parent_exists {
                            continue;
                        }
                        match local_task {
                            None => {
                                if local_dirty && local_meta.as_ref().and_then(|m| m.deleted_at.as_ref()).is_some() {
                                    let conflict = persist_conflict_on_tx(
                                        &tx,
                                        peer_device_id,
                                        "task",
                                        &remote_task.id,
                                        &remote_task.title,
                                        &serde_json::json!({
                                            "deleted": true,
                                            "deletedAt": local_meta.as_ref().and_then(|m| m.deleted_at.clone())
                                        }).to_string(),
                                        &serde_json::to_string(&remote_task).unwrap_or_default(),
                                        &serde_json::to_string(&local_meta).unwrap_or_default(),
                                        &serde_json::to_string(change).unwrap_or_default(),
                                        &now,
                                    )?;
                                    conflicts.push(conflict);
                                } else {
                                    insert_task_on_tx(&tx, &remote_task).map_err(|e| e.to_string())?;
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "task",
                                        &remote_task.id,
                                        change.version,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                    added += 1;
                                }
                            }
                            Some(lt) => {
                                if tasks_content_equal(&lt, &remote_task) {
                                    let ver = change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(1));
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "task",
                                        &lt.id,
                                        ver,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                } else if local_dirty {
                                    // Never blindly merge incompatible task completion or edits!
                                    let conflict = persist_conflict_on_tx(
                                        &tx,
                                        peer_device_id,
                                        "task",
                                        &lt.id,
                                        &lt.title,
                                        &serde_json::to_string(&lt).unwrap_or_default(),
                                        &serde_json::to_string(&remote_task).unwrap_or_default(),
                                        &serde_json::to_string(&local_meta).unwrap_or_default(),
                                        &serde_json::to_string(change).unwrap_or_default(),
                                        &now,
                                    )?;
                                    conflicts.push(conflict);
                                } else {
                                    upsert_task_on_tx(&tx, &remote_task).map_err(|e| e.to_string())?;
                                    let ver = change.version.max(local_meta.as_ref().map(|m| m.version).unwrap_or(1));
                                    write_synced_meta_on_tx(
                                        &tx,
                                        "task",
                                        &remote_task.id,
                                        ver,
                                        &change.origin_device_id,
                                        &change.updated_at,
                                        None,
                                    )?;
                                    updated += 1;
                                }
                            }
                        }
                    }
                }
                "completion" => {
                    if let Some(ref deleted_at) = change.deleted_at {
                        let removed = tx
                            .execute(
                                "DELETE FROM task_completions WHERE id = ?1",
                                params![change.entity_id],
                            )
                            .map_err(|e| e.to_string())?;
                        write_synced_meta_on_tx(
                            &tx,
                            "completion",
                            &change.entity_id,
                            change.version,
                            &change.origin_device_id,
                            deleted_at,
                            Some(deleted_at),
                        )?;
                        if removed > 0 {
                            deleted += 1;
                        }
                    } else if let Some(ref payload) = change.payload {
                        let remote_cmp: CompletionRecord = serde_json::from_value(payload.clone())
                            .map_err(|e| format!("Invalid remote completion payload: {}", e))?;
                        let parent_exists = read_single_note(&tx, &remote_cmp.note_id)
                            .map_err(|e| e.to_string())?
                            .is_some();
                        if !parent_exists {
                            continue;
                        }
                        let exists: bool = tx
                            .query_row(
                                "SELECT 1 FROM task_completions WHERE id = ?1 OR (task_id = ?2 AND period_key = ?3)",
                                params![remote_cmp.id, remote_cmp.task_id, remote_cmp.period_key],
                                |_| Ok(true),
                            )
                            .optional()
                            .map_err(|e| e.to_string())?
                            .unwrap_or(false);
                        if !exists {
                            insert_completion_on_tx(&tx, &remote_cmp).map_err(|e| e.to_string())?;
                            added += 1;
                        }
                        write_synced_meta_on_tx(
                            &tx,
                            "completion",
                            &remote_cmp.id,
                            change.version,
                            &change.origin_device_id,
                            &change.updated_at,
                            None,
                        )?;
                    }
                }
                _ => {}
            }
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok(DeltaApplyOutcome {
            added,
            updated,
            deleted,
            conflicts,
        })
    }

    /// Marks locally pushed entities as synced up to `pushed_seq` and prunes tombstones
    /// ONLY once every active (non-revoked) paired device has acknowledged them.
    pub fn mark_pushed_and_prune_tombstones(&self, pushed_seq: i64) -> Result<usize> {
        self.conn.execute(
            "UPDATE sync_metadata
             SET last_synced_version = version
             WHERE change_seq <= ?1 AND last_synced_version < version",
            params![pushed_seq],
        )?;

        let active_peers: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sync_peers WHERE revoked_at IS NULL",
            [],
            |row| row.get(0),
        )?;
        if active_peers == 0 {
            return Ok(0);
        }

        // Minimum acknowledged seq across all active peers
        let min_acked_seq: i64 = self.conn.query_row(
            "SELECT COALESCE(MIN(COALESCE(c.last_pushed_seq, 0)), 0)
             FROM sync_peers p
             LEFT JOIN sync_cursors c ON c.peer_device_id = p.peer_device_id
             WHERE p.revoked_at IS NULL",
            [],
            |row| row.get(0),
        )?;

        if min_acked_seq <= 0 {
            return Ok(0);
        }

        let pruned = self.conn.execute(
            "DELETE FROM sync_metadata
             WHERE deleted_at IS NOT NULL AND change_seq <= ?1",
            params![min_acked_seq],
        )?;
        Ok(pruned)
    }

    // ========================================================================
    // Persisted Conflict Listing & Resolution
    // ========================================================================

    pub fn list_unresolved_conflicts(&self) -> Result<Vec<PersistedSyncConflict>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, peer_device_id, entity_type, entity_id, title,
                    local_json, remote_json, local_meta_json, remote_meta_json,
                    detected_at, resolved_at, resolution
             FROM sync_conflicts
             WHERE resolved_at IS NULL
             ORDER BY detected_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PersistedSyncConflict {
                    id: row.get(0)?,
                    peer_device_id: row.get(1)?,
                    entity_type: row.get(2)?,
                    entity_id: row.get(3)?,
                    title: row.get(4)?,
                    local_json: row.get(5)?,
                    remote_json: row.get(6)?,
                    local_meta_json: row.get(7)?,
                    remote_meta_json: row.get(8)?,
                    detected_at: row.get(9)?,
                    resolved_at: row.get(10)?,
                    resolution: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn resolve_persisted_conflict(
        &mut self,
        conflict_id: &str,
        choice: ConflictResolutionChoice,
        manual: Option<ManualMergeFields>,
    ) -> std::result::Result<(), String> {
        let conflict = self
            .list_unresolved_conflicts()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|c| c.id == conflict_id)
            .ok_or_else(|| "Conflict record not found or already resolved.".to_string())?;

        let (_, _, _, role) = self.local_device_identity().map_err(|e| e.to_string())?;
        let local_is_computer = role == "server";
        let choose_local = (local_is_computer && choice == ConflictResolutionChoice::KeepComputer)
            || (!local_is_computer && choice == ConflictResolutionChoice::KeepPhone);
        let choose_remote = (local_is_computer && choice == ConflictResolutionChoice::KeepPhone)
            || (!local_is_computer && choice == ConflictResolutionChoice::KeepComputer);

        let now = Utc::now().to_rfc3339();
        let device_id = self.device_id.clone();
        let tx = self.conn.transaction().map_err(|e| e.to_string())?;

        if conflict.entity_type == "note" {
            let local_val: serde_json::Value =
                serde_json::from_str(&conflict.local_json).unwrap_or_default();
            let remote_val: serde_json::Value =
                serde_json::from_str(&conflict.remote_json).unwrap_or_default();

            if choose_local {
                if local_val.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                    tx.execute("DELETE FROM notes WHERE id = ?1", params![conflict.entity_id])
                        .map_err(|e| e.to_string())?;
                    record_sync_tombstone_on_conn(&tx, &device_id, "note", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                } else {
                    record_sync_upsert_on_conn(&tx, &device_id, "note", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                }
            } else if choose_remote {
                if remote_val.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                    tx.execute("DELETE FROM notes WHERE id = ?1", params![conflict.entity_id])
                        .map_err(|e| e.to_string())?;
                    record_sync_tombstone_on_conn(&tx, &device_id, "note", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                } else if let Ok(mut remote_note) = serde_json::from_value::<StickyNote>(remote_val) {
                    remote_note.updated_at = now.clone();
                    upsert_note_on_tx(&tx, &remote_note).map_err(|e| e.to_string())?;
                    record_sync_upsert_on_conn(&tx, &device_id, "note", &remote_note.id, &now)
                        .map_err(|e| e.to_string())?;
                }
            } else if choice == ConflictResolutionChoice::KeepBoth {
                if let Ok(mut remote_note) = serde_json::from_value::<StickyNote>(remote_val) {
                    remote_note.id = format!("note-{}", Uuid::new_v4().simple());
                    remote_note.title = format!("{} (Synced copy)", remote_note.title);
                    remote_note.updated_at = now.clone();
                    insert_note_on_tx(&tx, &remote_note).map_err(|e| e.to_string())?;
                    record_sync_upsert_on_conn(&tx, &device_id, "note", &remote_note.id, &now)
                        .map_err(|e| e.to_string())?;
                }
                record_sync_upsert_on_conn(&tx, &device_id, "note", &conflict.entity_id, &now)
                    .map_err(|e| e.to_string())?;
            } else if choice == ConflictResolutionChoice::ManualMerge {
                let mut base_note = read_single_note(&tx, &conflict.entity_id)
                    .map_err(|e| e.to_string())?
                    .or_else(|| serde_json::from_value::<StickyNote>(remote_val).ok())
                    .ok_or_else(|| "Unable to build manual merge target note.".to_string())?;
                if let Some(m) = manual {
                    if let Some(t) = m.title {
                        if !t.trim().is_empty() {
                            base_note.title = t.trim().to_string();
                        }
                    }
                    if let Some(c) = m.content {
                        base_note.content = c;
                    }
                    if let Some(col) = m.color {
                        if !col.trim().is_empty() {
                            base_note.color = col.trim().to_string();
                        }
                    }
                }
                base_note.updated_at = now.clone();
                upsert_note_on_tx(&tx, &base_note).map_err(|e| e.to_string())?;
                record_sync_upsert_on_conn(&tx, &device_id, "note", &base_note.id, &now)
                    .map_err(|e| e.to_string())?;
            }
        } else if conflict.entity_type == "task" {
            let local_val: serde_json::Value =
                serde_json::from_str(&conflict.local_json).unwrap_or_default();
            let remote_val: serde_json::Value =
                serde_json::from_str(&conflict.remote_json).unwrap_or_default();

            if choose_local {
                if local_val.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                    tx.execute("DELETE FROM tasks WHERE id = ?1", params![conflict.entity_id])
                        .map_err(|e| e.to_string())?;
                    record_sync_tombstone_on_conn(&tx, &device_id, "task", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                } else {
                    record_sync_upsert_on_conn(&tx, &device_id, "task", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                }
            } else if choose_remote {
                if remote_val.get("deleted").and_then(|v| v.as_bool()) == Some(true) {
                    tx.execute("DELETE FROM tasks WHERE id = ?1", params![conflict.entity_id])
                        .map_err(|e| e.to_string())?;
                    record_sync_tombstone_on_conn(&tx, &device_id, "task", &conflict.entity_id, &now)
                        .map_err(|e| e.to_string())?;
                } else if let Ok(remote_task) = serde_json::from_value::<TaskItem>(remote_val) {
                    upsert_task_on_tx(&tx, &remote_task).map_err(|e| e.to_string())?;
                    record_sync_upsert_on_conn(&tx, &device_id, "task", &remote_task.id, &now)
                        .map_err(|e| e.to_string())?;
                }
            } else if choice == ConflictResolutionChoice::KeepBoth {
                if let Ok(mut remote_task) = serde_json::from_value::<TaskItem>(remote_val) {
                    remote_task.id = format!("task-{}", Uuid::new_v4().simple());
                    remote_task.title = format!("{} (Synced copy)", remote_task.title);
                    insert_task_on_tx(&tx, &remote_task).map_err(|e| e.to_string())?;
                    record_sync_upsert_on_conn(&tx, &device_id, "task", &remote_task.id, &now)
                        .map_err(|e| e.to_string())?;
                }
                record_sync_upsert_on_conn(&tx, &device_id, "task", &conflict.entity_id, &now)
                    .map_err(|e| e.to_string())?;
            } else if choice == ConflictResolutionChoice::ManualMerge {
                let mut base_task = read_single_task(&tx, &conflict.entity_id)
                    .map_err(|e| e.to_string())?
                    .or_else(|| serde_json::from_value::<TaskItem>(remote_val).ok())
                    .ok_or_else(|| "Unable to build manual merge target task.".to_string())?;
                if let Some(m) = manual {
                    if let Some(t) = m.title {
                        if !t.trim().is_empty() {
                            base_task.title = t.trim().to_string();
                        }
                    }
                    if let Some(d) = m.details {
                        base_task.details = d.trim().to_string();
                    }
                    if let Some(done) = m.completed {
                        base_task.completed = done;
                    }
                }
                upsert_task_on_tx(&tx, &base_task).map_err(|e| e.to_string())?;
                record_sync_upsert_on_conn(&tx, &device_id, "task", &base_task.id, &now)
                    .map_err(|e| e.to_string())?;
            }
        }

        let res_label = match choice {
            ConflictResolutionChoice::KeepComputer => "keep_computer",
            ConflictResolutionChoice::KeepPhone => "keep_phone",
            ConflictResolutionChoice::KeepBoth => "keep_both",
            ConflictResolutionChoice::ManualMerge => "manual_merge",
        };
        tx.execute(
            "UPDATE sync_conflicts SET resolved_at = ?1, resolution = ?2 WHERE id = ?3",
            params![now, res_label, conflict_id],
        )
        .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    // ========================================================================
    // Synchronization History (Compact Metadata Only — Zero Note Content Copies)
    // ========================================================================

    pub fn record_sync_history(&self, entry: &SyncHistoryEntry) -> Result<()> {
        self.conn.execute(
            "INSERT INTO sync_history (
                id, started_at, completed_at, source_device_id, source_device_name,
                target_device_id, target_device_name, sync_type,
                added_count, updated_count, deleted_count, resolved_conflicts,
                status, error_message
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                entry.id,
                entry.started_at,
                entry.completed_at,
                entry.source_device_id,
                entry.source_device_name,
                entry.target_device_id,
                entry.target_device_name,
                entry.sync_type,
                entry.added_count as i64,
                entry.updated_count as i64,
                entry.deleted_count as i64,
                entry.resolved_conflicts as i64,
                entry.status,
                entry.error_message
            ],
        )?;
        // Keep history compact (most recent 50 runs)
        self.conn.execute(
            "DELETE FROM sync_history
             WHERE id NOT IN (
                 SELECT id FROM sync_history ORDER BY completed_at DESC LIMIT 50
             )",
            [],
        )?;
        Ok(())
    }

    pub fn list_sync_history(&self, limit: usize) -> Result<Vec<SyncHistoryEntry>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, started_at, completed_at, source_device_id, source_device_name,
                    target_device_id, target_device_name, sync_type,
                    added_count, updated_count, deleted_count, resolved_conflicts,
                    status, error_message
             FROM sync_history
             ORDER BY completed_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit.clamp(1, 100) as i64], |row| {
                Ok(SyncHistoryEntry {
                    id: row.get(0)?,
                    started_at: row.get(1)?,
                    completed_at: row.get(2)?,
                    source_device_id: row.get(3)?,
                    source_device_name: row.get(4)?,
                    target_device_id: row.get(5)?,
                    target_device_name: row.get(6)?,
                    sync_type: row.get(7)?,
                    added_count: row.get::<_, i64>(8)?.max(0) as usize,
                    updated_count: row.get::<_, i64>(9)?.max(0) as usize,
                    deleted_count: row.get::<_, i64>(10)?.max(0) as usize,
                    resolved_conflicts: row.get::<_, i64>(11)?.max(0) as usize,
                    status: row.get(12)?,
                    error_message: row.get(13)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }
}

// ============================================================================
// Internal SQLite Helper Functions
// ============================================================================

fn map_meta_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncEntityMeta> {
    Ok(SyncEntityMeta {
        entity_type: row.get(0)?,
        entity_id: row.get(1)?,
        version: row.get(2)?,
        last_synced_version: row.get(3)?,
        origin_device_id: row.get(4)?,
        updated_at: row.get(5)?,
        deleted_at: row.get(6)?,
        change_seq: row.get(7)?,
    })
}

fn read_notes_from_conn(conn: &Connection) -> Result<Vec<StickyNote>> {
    let mut stmt = conn.prepare(
        "SELECT id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity,
                created_at, updated_at
         FROM notes ORDER BY created_at ASC",
    )?;
    let rows = stmt
        .query_map([], map_note)?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

fn read_single_note(conn: &Connection, id: &str) -> Result<Option<StickyNote>> {
    conn.query_row(
        "SELECT id, title, kind, content, recurrence, color, pinned, archived,
                x, y, width, height, is_shaded, is_hidden, always_on_top, opacity,
                created_at, updated_at
         FROM notes WHERE id = ?1",
        params![id],
        map_note,
    )
    .optional()
}

fn map_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<StickyNote> {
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

fn read_tasks_from_conn(conn: &Connection) -> Result<Vec<TaskItem>> {
    let mut stmt = conn.prepare(
        "SELECT id, note_id, title, details, position, completed,
                schedule_days, schedule_day_of_month, schedule_recurrence,
                reminder_time, reminder_enabled, created_at
         FROM tasks ORDER BY note_id ASC, position ASC, created_at ASC",
    )?;
    let rows = stmt
        .query_map([], map_task)?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

fn read_single_task(conn: &Connection, id: &str) -> Result<Option<TaskItem>> {
    conn.query_row(
        "SELECT id, note_id, title, details, position, completed,
                schedule_days, schedule_day_of_month, schedule_recurrence,
                reminder_time, reminder_enabled, created_at
         FROM tasks WHERE id = ?1",
        params![id],
        map_task,
    )
    .optional()
}

fn map_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskItem> {
    let days_raw: String = row.get::<_, Option<String>>(6)?.unwrap_or_default();
    let dom_raw: Option<i32> = row.get(7)?;
    let dom = dom_raw
        .and_then(|v| u8::try_from(v).ok())
        .filter(|&d| (1..=31).contains(&d));
    Ok(TaskItem {
        id: row.get(0)?,
        note_id: row.get(1)?,
        title: row.get(2)?,
        details: row.get(3)?,
        position: row.get(4)?,
        completed: row.get::<_, i32>(5)? != 0,
        schedule_days: decode_schedule_days(&days_raw),
        schedule_day_of_month: dom,
        schedule_recurrence: row.get(8)?,
        reminder_time: row.get(9)?,
        reminder_enabled: row.get::<_, Option<i32>>(10)?.unwrap_or(1) != 0,
        created_at: row.get(11)?,
    })
}

fn read_completions_from_conn(conn: &Connection) -> Result<Vec<CompletionRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
         FROM task_completions ORDER BY completed_at ASC",
    )?;
    let rows = stmt
        .query_map([], map_completion)?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

fn read_single_completion(conn: &Connection, id: &str) -> Result<Option<CompletionRecord>> {
    conn.query_row(
        "SELECT id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
         FROM task_completions WHERE id = ?1",
        params![id],
        map_completion,
    )
    .optional()
}

fn map_completion(row: &rusqlite::Row<'_>) -> rusqlite::Result<CompletionRecord> {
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

fn read_metadata_from_conn(conn: &Connection) -> Result<Vec<SyncEntityMeta>> {
    let mut stmt = conn.prepare(
        "SELECT entity_type, entity_id, version, last_synced_version,
                origin_device_id, updated_at, deleted_at, change_seq
         FROM sync_metadata ORDER BY change_seq ASC",
    )?;
    let rows = stmt
        .query_map([], map_meta_row)?
        .collect::<Result<Vec<_>>>()?;
    Ok(rows)
}

fn insert_note_on_tx(conn: &Connection, n: &StickyNote) -> Result<()> {
    conn.execute(
        "INSERT INTO notes (
            id, title, kind, content, recurrence, color, pinned, archived,
            x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            n.id,
            n.title,
            n.kind,
            n.content,
            n.recurrence,
            n.color,
            n.pinned as i32,
            n.archived as i32,
            n.x,
            n.y,
            n.width,
            n.height,
            n.is_shaded as i32,
            n.is_hidden as i32,
            n.always_on_top as i32,
            n.opacity,
            n.created_at,
            n.updated_at
        ],
    )?;
    Ok(())
}

fn upsert_note_on_tx(conn: &Connection, n: &StickyNote) -> Result<()> {
    conn.execute(
        "INSERT INTO notes (
            id, title, kind, content, recurrence, color, pinned, archived,
            x, y, width, height, is_shaded, is_hidden, always_on_top, opacity, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            kind = excluded.kind,
            content = excluded.content,
            recurrence = excluded.recurrence,
            color = excluded.color,
            pinned = excluded.pinned,
            archived = excluded.archived,
            updated_at = excluded.updated_at",
        params![
            n.id,
            n.title,
            n.kind,
            n.content,
            n.recurrence,
            n.color,
            n.pinned as i32,
            n.archived as i32,
            n.x,
            n.y,
            n.width,
            n.height,
            n.is_shaded as i32,
            n.is_hidden as i32,
            n.always_on_top as i32,
            n.opacity,
            n.created_at,
            n.updated_at
        ],
    )?;
    Ok(())
}

fn insert_task_on_tx(conn: &Connection, t: &TaskItem) -> Result<()> {
    let encoded_days = encode_schedule_days(&t.schedule_days);
    conn.execute(
        "INSERT INTO tasks (
            id, note_id, title, details, position, completed,
            schedule_days, schedule_day_of_month, schedule_recurrence,
            reminder_time, reminder_enabled, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            t.id,
            t.note_id,
            t.title,
            t.details,
            t.position,
            t.completed as i32,
            encoded_days,
            t.schedule_day_of_month.map(|d| d as i32),
            t.schedule_recurrence,
            t.reminder_time,
            t.reminder_enabled as i32,
            t.created_at
        ],
    )?;
    Ok(())
}

fn upsert_task_on_tx(conn: &Connection, t: &TaskItem) -> Result<()> {
    let encoded_days = encode_schedule_days(&t.schedule_days);
    conn.execute(
        "INSERT INTO tasks (
            id, note_id, title, details, position, completed,
            schedule_days, schedule_day_of_month, schedule_recurrence,
            reminder_time, reminder_enabled, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(id) DO UPDATE SET
            note_id = excluded.note_id,
            title = excluded.title,
            details = excluded.details,
            position = excluded.position,
            completed = excluded.completed,
            schedule_days = excluded.schedule_days,
            schedule_day_of_month = excluded.schedule_day_of_month,
            schedule_recurrence = excluded.schedule_recurrence,
            reminder_time = excluded.reminder_time,
            reminder_enabled = excluded.reminder_enabled",
        params![
            t.id,
            t.note_id,
            t.title,
            t.details,
            t.position,
            t.completed as i32,
            encoded_days,
            t.schedule_day_of_month.map(|d| d as i32),
            t.schedule_recurrence,
            t.reminder_time,
            t.reminder_enabled as i32,
            t.created_at
        ],
    )?;
    Ok(())
}

fn insert_completion_on_tx(conn: &Connection, c: &CompletionRecord) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO task_completions (
            id, task_id, note_id, recurrence, period_key, task_title_snapshot, completed_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            c.id,
            c.task_id,
            c.note_id,
            c.recurrence,
            c.period_key,
            c.task_title_snapshot,
            c.completed_at
        ],
    )?;
    Ok(())
}

fn write_synced_meta_on_tx(
    conn: &Connection,
    entity_type: &str,
    entity_id: &str,
    version: i64,
    origin_device_id: &str,
    updated_at: &str,
    deleted_at: Option<&str>,
) -> std::result::Result<(), String> {
    let seq = next_change_seq_on_conn(conn).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO sync_metadata (
            entity_type, entity_id, version, last_synced_version,
            origin_device_id, updated_at, deleted_at, change_seq
         ) VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET
            version = excluded.version,
            last_synced_version = excluded.last_synced_version,
            origin_device_id = excluded.origin_device_id,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at,
            change_seq = excluded.change_seq",
        params![
            entity_type,
            entity_id,
            version,
            origin_device_id,
            updated_at,
            deleted_at,
            seq
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn persist_conflict_on_tx(
    conn: &Connection,
    peer_device_id: &str,
    entity_type: &str,
    entity_id: &str,
    title: &str,
    local_json: &str,
    remote_json: &str,
    local_meta_json: &str,
    remote_meta_json: &str,
    detected_at: &str,
) -> std::result::Result<PersistedSyncConflict, String> {
    // Avoid duplicate unresolved conflict rows for the exact same entity
    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM sync_conflicts
             WHERE peer_device_id = ?1 AND entity_type = ?2 AND entity_id = ?3 AND resolved_at IS NULL",
            params![peer_device_id, entity_type, entity_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let id = existing_id.unwrap_or_else(|| format!("conf-{}", Uuid::new_v4().simple()));
    conn.execute(
        "INSERT INTO sync_conflicts (
            id, peer_device_id, entity_type, entity_id, title,
            local_json, remote_json, local_meta_json, remote_meta_json,
            detected_at, resolved_at, resolution
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, NULL)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            local_json = excluded.local_json,
            remote_json = excluded.remote_json,
            local_meta_json = excluded.local_meta_json,
            remote_meta_json = excluded.remote_meta_json,
            detected_at = excluded.detected_at",
        params![
            id,
            peer_device_id,
            entity_type,
            entity_id,
            title,
            local_json,
            remote_json,
            local_meta_json,
            remote_meta_json,
            detected_at
        ],
    )
    .map_err(|e| e.to_string())?;

    Ok(PersistedSyncConflict {
        id,
        peer_device_id: peer_device_id.to_string(),
        entity_type: entity_type.to_string(),
        entity_id: entity_id.to_string(),
        title: title.to_string(),
        local_json: local_json.to_string(),
        remote_json: remote_json.to_string(),
        local_meta_json: local_meta_json.to_string(),
        remote_meta_json: remote_meta_json.to_string(),
        detected_at: detected_at.to_string(),
        resolved_at: None,
        resolution: None,
    })
}

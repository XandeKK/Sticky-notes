PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'checklist')),
    content TEXT NOT NULL DEFAULT '',
    recurrence TEXT CHECK (recurrence IN ('daily', 'weekly', 'monthly') OR recurrence IS NULL),
    color TEXT NOT NULL DEFAULT 'butter',
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    x INTEGER NOT NULL DEFAULT 100,
    y INTEGER NOT NULL DEFAULT 100,
    width INTEGER NOT NULL DEFAULT 320,
    height INTEGER NOT NULL DEFAULT 380,
    is_shaded INTEGER NOT NULL DEFAULT 0,
    is_hidden INTEGER NOT NULL DEFAULT 0,
    always_on_top INTEGER NOT NULL DEFAULT 0,
    opacity REAL NOT NULL DEFAULT 0.97,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    schedule_days TEXT NOT NULL DEFAULT '',
    schedule_day_of_month INTEGER,
    schedule_recurrence TEXT CHECK (schedule_recurrence IN ('daily', 'weekly', 'monthly') OR schedule_recurrence IS NULL),
    reminder_time TEXT,
    reminder_enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_note_position ON tasks(note_id, position);

CREATE TABLE IF NOT EXISTS reminder_deliveries (
    occurrence_key TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    delivered_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_completions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    recurrence TEXT NOT NULL CHECK (recurrence IN ('daily', 'weekly', 'monthly')),
    period_key TEXT NOT NULL,
    task_title_snapshot TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    UNIQUE(task_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_completions_recurrence_period ON task_completions(recurrence, period_key);
CREATE INDEX IF NOT EXISTS idx_completions_note_period ON task_completions(note_id, period_key);

CREATE TABLE IF NOT EXISTS preferences (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS undo_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stack TEXT NOT NULL CHECK (stack IN ('undo', 'redo')),
    label TEXT NOT NULL,
    action_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_undo_history_stack_id ON undo_history(stack, id);

-- Local-network Linux <-> Android synchronization metadata (kept separate from note content)
CREATE TABLE IF NOT EXISTS sync_device (
    device_id TEXT PRIMARY KEY,
    device_name TEXT NOT NULL,
    platform TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('server', 'client')),
    paired_peer_id TEXT,
    paired_peer_name TEXT,
    paired_peer_host TEXT,
    protocol_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_metadata (
    entity_type TEXT NOT NULL CHECK (entity_type IN ('note', 'task', 'completion')),
    entity_id TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    last_synced_version INTEGER NOT NULL DEFAULT 0,
    origin_device_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    change_seq INTEGER NOT NULL,
    PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_metadata_change_seq ON sync_metadata(change_seq);
CREATE INDEX IF NOT EXISTS idx_sync_metadata_deleted ON sync_metadata(entity_type, deleted_at);

CREATE TABLE IF NOT EXISTS sync_cursors (
    peer_device_id TEXT PRIMARY KEY,
    peer_name TEXT NOT NULL,
    last_pushed_seq INTEGER NOT NULL DEFAULT 0,
    last_pulled_cursor TEXT,
    last_sync_at TEXT,
    last_sync_status TEXT NOT NULL DEFAULT 'not_configured',
    conflict_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_peers (
    peer_device_id TEXT PRIMARY KEY,
    peer_name TEXT NOT NULL,
    peer_platform TEXT NOT NULL,
    peer_role TEXT NOT NULL CHECK (peer_role IN ('server', 'client')),
    peer_host TEXT,
    peer_port INTEGER,
    shared_secret_b64 TEXT NOT NULL,
    auth_token_hash TEXT NOT NULL,
    auth_token_client TEXT,
    initial_sync_completed INTEGER NOT NULL DEFAULT 0,
    initial_sync_strategy TEXT,
    paired_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS sync_history (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    source_device_id TEXT NOT NULL,
    source_device_name TEXT NOT NULL,
    target_device_id TEXT NOT NULL,
    target_device_name TEXT NOT NULL,
    sync_type TEXT NOT NULL,
    added_count INTEGER NOT NULL DEFAULT 0,
    updated_count INTEGER NOT NULL DEFAULT 0,
    deleted_count INTEGER NOT NULL DEFAULT 0,
    resolved_conflicts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'cancelled')),
    error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_history_completed_at ON sync_history(completed_at DESC);

CREATE TABLE IF NOT EXISTS sync_backups (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
    id TEXT PRIMARY KEY,
    peer_device_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('note', 'task')),
    entity_id TEXT NOT NULL,
    title TEXT NOT NULL,
    local_json TEXT NOT NULL,
    remote_json TEXT NOT NULL,
    local_meta_json TEXT NOT NULL,
    remote_meta_json TEXT NOT NULL,
    detected_at TEXT NOT NULL,
    resolved_at TEXT,
    resolution TEXT
);



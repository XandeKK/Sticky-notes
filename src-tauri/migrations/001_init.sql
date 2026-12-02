-- Smart Sticky Notes SQLite Schema (Local Offline Storage)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'checklist')),
    content TEXT NOT NULL DEFAULT '',
    recurrence TEXT CHECK (recurrence IN ('daily', 'weekly', 'monthly') OR recurrence IS NULL),
    color TEXT NOT NULL DEFAULT 'paper',
    icon TEXT NOT NULL DEFAULT 'check-square',
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    x INTEGER NOT NULL DEFAULT 48,
    y INTEGER NOT NULL DEFAULT 48,
    width INTEGER NOT NULL DEFAULT 330,
    height INTEGER NOT NULL DEFAULT 375,
    z_index INTEGER NOT NULL DEFAULT 10,
    is_floating INTEGER NOT NULL DEFAULT 1,
    is_minimized INTEGER NOT NULL DEFAULT 0,
    is_hidden INTEGER NOT NULL DEFAULT 0,
    always_on_top INTEGER NOT NULL DEFAULT 0,
    opacity REAL NOT NULL DEFAULT 0.96,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_note_pos ON tasks(note_id, position);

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

CREATE INDEX IF NOT EXISTS idx_completions_period ON task_completions(recurrence, period_key);
CREATE INDEX IF NOT EXISTS idx_completions_note_period ON task_completions(note_id, period_key);

CREATE TABLE IF NOT EXISTS preferences (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);

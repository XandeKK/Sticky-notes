import { AppDataSnapshot } from '../types/notes';
import { createInitialSeedData, DEFAULT_PREFERENCES } from '../utils/recurrence';

const STORAGE_KEY = 'smart_sticky_notes_sqlite_store_v1';

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals };
  return w.__TAURI_INTERNALS__ ?? null;
}

export function isTauriRuntime(): boolean {
  return getTauriInternals() !== null;
}

/**
 * Loads application data from the native Tauri SQLite backend when running on Linux,
 * or from persistent local browser storage in the web preview.
 */
export async function loadAppData(): Promise<AppDataSnapshot> {
  const tauri = getTauriInternals();
  if (tauri) {
    try {
      const snapshot = await tauri.invoke<AppDataSnapshot>('load_snapshot');
      if (snapshot && Array.isArray(snapshot.notes)) {
        return {
          ...snapshot,
          preferences: { ...DEFAULT_PREFERENCES, ...snapshot.preferences },
        };
      }
    } catch (err) {
      console.error('Tauri SQLite load failed, falling back to local cache:', err);
    }
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppDataSnapshot>;
      if (Array.isArray(parsed.notes) && Array.isArray(parsed.tasks) && Array.isArray(parsed.completions)) {
        return {
          version: parsed.version ?? 1,
          exportedAt: parsed.exportedAt ?? new Date().toISOString(),
          notes: parsed.notes,
          tasks: parsed.tasks,
          completions: parsed.completions,
          preferences: { ...DEFAULT_PREFERENCES, ...(parsed.preferences ?? {}) },
        };
      }
    }
  } catch (err) {
    console.error('Failed to read local storage:', err);
  }

  const seed = createInitialSeedData(new Date());
  const snapshot: AppDataSnapshot = {
    version: 1,
    exportedAt: new Date().toISOString(),
    ...seed,
  };
  await saveAppData(snapshot);
  return snapshot;
}

/**
 * Persists the full relational state atomically to Tauri SQLite (when on desktop)
 * and localStorage (instant offline persistence).
 */
export async function saveAppData(snapshot: AppDataSnapshot): Promise<void> {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch (err) {
    console.error('Failed to write local storage:', err);
  }

  const tauri = getTauriInternals();
  if (tauri) {
    try {
      await tauri.invoke('save_snapshot', { snapshot });
    } catch (err) {
      console.error('Tauri SQLite save failed:', err);
    }
  }
}

/**
 * Requests the native Tauri window manager to open or focus an independent
 * floating Linux window for a sticky note when running under Tauri.
 */
export async function syncNativeNoteWindow(noteId: string, action: 'open' | 'close' | 'toggle_top'): Promise<void> {
  const tauri = getTauriInternals();
  if (!tauri) return;
  try {
    await tauri.invoke('manage_note_window', { noteId, action });
  } catch (err) {
    console.error('Native window command failed:', err);
  }
}

/**
 * Validates and parses an imported JSON backup file.
 */
export function parseImportedSnapshot(rawJson: string): AppDataSnapshot {
  const parsed = JSON.parse(rawJson) as Partial<AppDataSnapshot>;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Backup file is not a valid JSON object.');
  }
  if (!Array.isArray(parsed.notes) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.completions)) {
    throw new Error('Backup file is missing required notes, tasks, or completions arrays.');
  }
  return {
    version: typeof parsed.version === 'number' ? parsed.version : 1,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
    notes: parsed.notes,
    tasks: parsed.tasks,
    completions: parsed.completions,
    preferences: { ...DEFAULT_PREFERENCES, ...(parsed.preferences ?? {}) },
  };
}

/**
 * Triggers a clean browser file download of the full application JSON backup.
 */
export function downloadBackupJson(snapshot: AppDataSnapshot): void {
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  a.href = url;
  a.download = `smart-sticky-notes-backup-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

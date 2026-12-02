/**
 * Tauri 2 Native IPC Client (Vanilla JavaScript).
 * Communicates with the Rust + SQLite backend and native Linux Window Manager.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export function isNativeTauri() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export async function startNativeWindowDrag() {
  if (!isNativeTauri()) return;
  try {
    await getCurrentWindow().startDragging();
  } catch (err) {
    console.error('Native window drag failed:', err);
  }
}

export async function onAppEvent(eventName, handler) {
  if (!isNativeTauri()) {
    const channel = new BroadcastChannel('smart_sticky_notes_sync');
    const listener = (ev) => {
      if (ev.data && ev.data.name === eventName) handler(ev.data.payload);
    };
    channel.addEventListener('message', listener);
    return () => {
      channel.removeEventListener('message', listener);
      channel.close();
    };
  }
  return listen(eventName, (event) => handler(event.payload));
}

// Lightweight local fallback strictly when Vite dev HTML is inspected outside Tauri.
const FALLBACK_KEY = 'smart_sticky_notes_tauri_dev_cache_v3';

export const DEFAULT_PREFERENCES = {
  theme: 'light',
  weeklyResetDay: 1,
  startMinimized: false,
  launchAtLogin: false,
  enableNotifications: false,
  defaultAlwaysOnTop: false,
  windowTransparency: true,
  globalShortcut: 'Ctrl+Alt+N',
  sidebarEnabled: true,
  sidebarPosition: 'right',
  sidebarHorizontalAlign: 'edge',
  sidebarVerticalAlign: 'center',
  sidebarMonitor: 'primary',
  sidebarWidth: 280,
  sidebarCollapsedWidth: 44,
  sidebarVerticalOffset: 0,
  sidebarEdgeOffset: 0,
  sidebarAutoHide: true,
  sidebarAutoHideDelayMs: 450,
  sidebarExpandOnHover: true,
  sidebarPinned: false,
  sidebarOpacity: 0.94,
};

function notifyFallback(name = 'notes-changed', payload = null) {
  try {
    const ch = new BroadcastChannel('smart_sticky_notes_sync');
    ch.postMessage({ name, payload });
    ch.close();
  } catch {
    // Ignore if unsupported
  }
}

function defaultFallbackState() {
  const now = new Date().toISOString();
  return {
    notes: [
      {
        id: 'note-daily-1',
        title: 'Daily Essentials',
        kind: 'checklist',
        content: '',
        recurrence: 'daily',
        color: 'butter',
        pinned: true,
        archived: false,
        x: 80,
        y: 90,
        width: 320,
        height: 390,
        isShaded: false,
        isHidden: false,
        alwaysOnTop: true,
        opacity: 0.97,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'note-weekly-1',
        title: 'Weekly Maintenance',
        kind: 'checklist',
        content: '',
        recurrence: 'weekly',
        color: 'sage',
        pinned: true,
        archived: false,
        x: 425,
        y: 90,
        width: 320,
        height: 360,
        isShaded: false,
        isHidden: false,
        alwaysOnTop: false,
        opacity: 0.97,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'note-monthly-1',
        title: 'Monthly Reset',
        kind: 'checklist',
        content: '',
        recurrence: 'monthly',
        color: 'sky',
        pinned: false,
        archived: false,
        x: 770,
        y: 90,
        width: 320,
        height: 350,
        isShaded: false,
        isHidden: true,
        alwaysOnTop: false,
        opacity: 0.97,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'note-text-1',
        title: 'Scratchpad',
        kind: 'text',
        content: 'Run `npm run tauri dev` on Linux to launch native floating notes and the edge sidebar.',
        recurrence: null,
        color: 'paper',
        pinned: false,
        archived: false,
        x: 80,
        y: 505,
        width: 320,
        height: 220,
        isShaded: false,
        isHidden: false,
        alwaysOnTop: false,
        opacity: 0.97,
        createdAt: now,
        updatedAt: now,
      },
    ],
    tasks: [
      { id: 'task-d1', noteId: 'note-daily-1', title: "Review today's top 3 priorities", details: 'Before opening email or chat', position: 0, createdAt: now },
      { id: 'task-d2', noteId: 'note-daily-1', title: '90-minute deep focus block', details: '', position: 1, createdAt: now },
      { id: 'task-d3', noteId: 'note-daily-1', title: 'Clear inbox & code reviews', details: '', position: 2, createdAt: now },
      { id: 'task-w1', noteId: 'note-weekly-1', title: 'Run Linux system updates', details: '', position: 0, createdAt: now },
      { id: 'task-w2', noteId: 'note-weekly-1', title: 'Verify dotfiles & notes backup', details: '', position: 1, createdAt: now },
      { id: 'task-m1', noteId: 'note-monthly-1', title: 'Review monthly budget & subscriptions', details: '', position: 0, createdAt: now },
    ],
    completions: [],
    preferences: { ...DEFAULT_PREFERENCES },
  };
}

function readFallback() {
  try {
    const raw = window.localStorage.getItem(FALLBACK_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        ...parsed,
        preferences: { ...DEFAULT_PREFERENCES, ...(parsed.preferences || {}) },
      };
    }
  } catch {
    // Ignore storage read issues
  }
  const initial = defaultFallbackState();
  writeFallback(initial);
  return initial;
}

function writeFallback(data) {
  try {
    window.localStorage.setItem(FALLBACK_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage write issues
  }
  notifyFallback('notes-changed');
}

export const api = {
  async getAllData() {
    if (isNativeTauri()) return invoke('get_all_data');
    return readFallback();
  },

  async createNote(input, openWindow = true) {
    if (isNativeTauri()) return invoke('create_note', { input, openWindow });
    const state = readFallback();
    const now = new Date().toISOString();
    const id = `note-${Date.now().toString(36)}`;
    const note = {
      id,
      title: input.title.trim(),
      kind: input.kind === 'checklist' ? 'checklist' : 'text',
      content: input.content || '',
      recurrence: input.kind === 'checklist' ? input.recurrence || 'daily' : null,
      color: input.color || 'butter',
      pinned: Boolean(input.pinned),
      archived: false,
      x: 100,
      y: 100,
      width: 320,
      height: 380,
      isShaded: false,
      isHidden: false,
      alwaysOnTop: Boolean(input.alwaysOnTop),
      opacity: 0.97,
      createdAt: now,
      updatedAt: now,
    };
    state.notes.unshift(note);
    if (Array.isArray(input.initialTasks)) {
      input.initialTasks.forEach((t, idx) => {
        if (!t.trim()) return;
        state.tasks.push({
          id: `task-${Date.now().toString(36)}-${idx}`,
          noteId: id,
          title: t.trim(),
          details: '',
          position: idx,
          createdAt: now,
        });
      });
    }
    writeFallback(state);
    return note;
  },

  async updateNote(input) {
    if (isNativeTauri()) return invoke('update_note', { input });
    const state = readFallback();
    const target = state.notes.find((n) => n.id === input.id);
    if (target) {
      Object.assign(target, input, { updatedAt: new Date().toISOString() });
      if (input.archived) target.isHidden = true;
      writeFallback(state);
    }
    return target || null;
  },

  async deleteNote(noteId) {
    if (isNativeTauri()) return invoke('delete_note', { noteId });
    const state = readFallback();
    state.notes = state.notes.filter((n) => n.id !== noteId);
    state.tasks = state.tasks.filter((t) => t.noteId !== noteId);
    state.completions = state.completions.filter((c) => c.noteId !== noteId);
    writeFallback(state);
  },

  async createTask(input) {
    if (isNativeTauri()) return invoke('create_task', { input });
    const state = readFallback();
    const noteTasks = state.tasks.filter((t) => t.noteId === input.noteId);
    const task = {
      id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      noteId: input.noteId,
      title: input.title.trim(),
      details: (input.details || '').trim(),
      position: noteTasks.length,
      createdAt: new Date().toISOString(),
    };
    state.tasks.push(task);
    writeFallback(state);
    return task;
  },

  async updateTask(input) {
    if (isNativeTauri()) return invoke('update_task', { input });
    const state = readFallback();
    const t = state.tasks.find((item) => item.id === input.id);
    if (t) {
      if (input.title !== undefined && input.title.trim()) t.title = input.title.trim();
      if (input.details !== undefined) t.details = input.details.trim();
      writeFallback(state);
    }
  },

  async deleteTask(taskId) {
    if (isNativeTauri()) return invoke('delete_task', { taskId });
    const state = readFallback();
    state.tasks = state.tasks.filter((t) => t.id !== taskId);
    writeFallback(state);
  },

  async reorderTasks(noteId, orderedIds) {
    if (isNativeTauri()) return invoke('reorder_tasks', { noteId, orderedIds });
    const state = readFallback();
    const map = new Map(orderedIds.map((id, i) => [id, i]));
    state.tasks.forEach((t) => {
      if (t.noteId === noteId && map.has(t.id)) t.position = map.get(t.id);
    });
    writeFallback(state);
  },

  async toggleTaskCompletion(noteId, taskId, periodKey) {
    if (isNativeTauri()) return invoke('toggle_task_completion', { noteId, taskId, periodKey });
    const state = readFallback();
    const idx = state.completions.findIndex((c) => c.taskId === taskId && c.periodKey === periodKey);
    if (idx >= 0) {
      state.completions.splice(idx, 1);
      writeFallback(state);
      return false;
    }
    const note = state.notes.find((n) => n.id === noteId);
    const task = state.tasks.find((t) => t.id === taskId);
    state.completions.push({
      id: `cmp-${taskId}-${periodKey}`,
      taskId,
      noteId,
      recurrence: note?.recurrence || 'daily',
      periodKey,
      taskTitleSnapshot: task?.title || 'Task',
      completedAt: new Date().toISOString(),
    });
    writeFallback(state);
    return true;
  },

  async openNoteWindow(noteId) {
    if (isNativeTauri()) return invoke('open_note_window', { noteId });
    window.location.href = `note.html?id=${encodeURIComponent(noteId)}`;
  },

  async hideNoteWindow(noteId) {
    if (isNativeTauri()) return invoke('hide_note_window', { noteId });
    const state = readFallback();
    const n = state.notes.find((item) => item.id === noteId);
    if (n) {
      n.isHidden = true;
      writeFallback(state);
    }
    window.location.href = 'index.html';
  },

  async showAllNoteWindows() {
    if (isNativeTauri()) return invoke('show_all_note_windows');
    const state = readFallback();
    state.notes.forEach((n) => {
      if (!n.archived) n.isHidden = false;
    });
    writeFallback(state);
  },

  async hideAllNoteWindows() {
    if (isNativeTauri()) return invoke('hide_all_note_windows');
    const state = readFallback();
    state.notes.forEach((n) => {
      if (!n.archived) n.isHidden = true;
    });
    writeFallback(state);
  },

  async toggleNoteAlwaysOnTop(noteId) {
    if (isNativeTauri()) return invoke('toggle_note_always_on_top', { noteId });
    const state = readFallback();
    const n = state.notes.find((item) => item.id === noteId);
    if (!n) return false;
    n.alwaysOnTop = !n.alwaysOnTop;
    writeFallback(state);
    return n.alwaysOnTop;
  },

  async setNoteShaded(noteId, shaded) {
    if (isNativeTauri()) return invoke('set_note_shaded', { noteId, shaded });
    const state = readFallback();
    const n = state.notes.find((item) => item.id === noteId);
    if (n) {
      n.isShaded = shaded;
      writeFallback(state);
    }
  },

  async openSidebarWindow() {
    if (isNativeTauri()) return invoke('open_sidebar_window');
    window.location.href = 'sidebar.html';
  },

  async hideSidebarWindow() {
    if (isNativeTauri()) return invoke('hide_sidebar_window');
    window.location.href = 'index.html';
  },

  async toggleSidebarWindow() {
    if (isNativeTauri()) return invoke('toggle_sidebar_window');
    window.location.href = 'sidebar.html';
    return 'collapsed';
  },

  async getSidebarVisibility() {
    if (isNativeTauri()) return invoke('get_sidebar_visibility');
    return 'collapsed';
  },

  async getSidebarState() {
    if (isNativeTauri()) return invoke('get_sidebar_state');
    return {
      visibility: 'collapsed',
      expanded: false,
      visible: true,
      pinned: false,
      autoHide: true,
      nativeWidth: 44,
      targetWidth: 44,
      seq: 0,
    };
  },

  async setSidebarExpanded(expanded) {
    if (isNativeTauri()) return invoke('set_sidebar_expanded', { expanded });
  },

  async repositionSidebarWindow() {
    if (isNativeTauri()) return invoke('reposition_sidebar_window');
    return 'Browser preview mode (run `npm run tauri dev` on Linux for native positioning)';
  },

  async getAvailableMonitors() {
    if (isNativeTauri()) return invoke('get_available_monitors');
    return [
      {
        name: 'Primary Monitor',
        index: 0,
        isPrimary: true,
        x: 0,
        y: 0,
        width: window.screen.width || 1920,
        height: window.screen.height || 1080,
        logicalX: 0,
        logicalY: 0,
        logicalWidth: window.screen.width || 1920,
        logicalHeight: window.screen.height || 1080,
        scaleFactor: window.devicePixelRatio || 1,
      },
    ];
  },

  async logSidebarEvent(event, detail = '') {
    if (isNativeTauri()) {
      try {
        await invoke('log_sidebar_event', { event, detail });
      } catch {
        // Ignore logging errors
      }
    }
  },

  async openManagerWindow(tab = null) {
    if (isNativeTauri()) return invoke('open_manager_window', { tab });
    window.location.href = tab ? `index.html?tab=${encodeURIComponent(tab)}` : 'index.html';
  },

  async updatePreferences(preferences) {
    if (isNativeTauri()) return invoke('update_preferences', { preferences });
    const state = readFallback();
    state.preferences = { ...DEFAULT_PREFERENCES, ...preferences };
    writeFallback(state);
    notifyFallback('preferences-changed', state.preferences);
  },

  async exportBackup() {
    if (isNativeTauri()) return invoke('export_backup');
    const state = readFallback();
    return { version: 1, exportedAt: new Date().toISOString(), ...state };
  },

  async importBackup(backup) {
    if (isNativeTauri()) return invoke('import_backup', { backup });
    writeFallback({
      notes: backup.notes || [],
      tasks: backup.tasks || [],
      completions: backup.completions || [],
      preferences: { ...DEFAULT_PREFERENCES, ...(backup.preferences || {}) },
    });
  },

  async getSystemInfo() {
    if (isNativeTauri()) return invoke('get_system_info');
    return {
      displayServer: 'Tauri WebView required (run `npm run tauri dev` on Linux)',
      desktopEnv: 'Linux Desktop (GNOME / KDE Plasma)',
      dbPath: '~/.local/share/smart-sticky-notes/notes.db',
      altTabBehavior: 'Applies native org_kde_plasma_shell (Wayland) or EWMH (X11) on Linux',
      sidebarPositionStatus: 'Native positioning requires Tauri desktop runtime',
      monitors: [],
    };
  },

  async sendDailyReminder() {
    if (isNativeTauri()) return invoke('send_daily_reminder');
    return 0;
  },
};

/**
 * Tauri 2 Native IPC Client (Vanilla JavaScript).
 * Communicates with the Rust + SQLite backend and native Linux Window Manager.
 */
import { exit as exitTauriApp, onBackButtonPress } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  evaluateDueReminders,
  getEffectiveTaskPeriodKey,
  getEffectiveTaskRecurrence,
  normalizeDayOfMonth,
  normalizeReminderTime,
  normalizeScheduleDays,
} from './recurrence.js';

export function isNativeTauri() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

let activeAndroidBackListener = null;

/**
 * Registers a single native Android hardware/gesture Back button interceptor
 * via Tauri 2's built-in `onBackButtonPress` (`OnBackPressedDispatcher`).
 *
 * Replaces any previously registered listener to prevent duplicate handlers.
 * No-ops safely on Linux/macOS/Windows desktop and non-Tauri browser previews.
 */
export async function registerAndroidBackHandler(handler) {
  if (!isNativeTauri() || typeof handler !== 'function') {
    return () => {};
  }

  let platformInfo = null;
  try {
    platformInfo = await invoke('get_platform_info');
  } catch {
    platformInfo = null;
  }

  if (!platformInfo || platformInfo.platform !== 'android') {
    return () => {};
  }

  if (activeAndroidBackListener) {
    const previous = activeAndroidBackListener;
    activeAndroidBackListener = null;
    try {
      await previous.unregister();
    } catch {
      // Ignore cleanup errors for stale listener
    }
  }

  const listener = await onBackButtonPress((payload) => {
    handler(payload || { canGoBack: false });
  });
  activeAndroidBackListener = listener;

  let unregistered = false;
  return async () => {
    if (unregistered) return;
    unregistered = true;
    if (activeAndroidBackListener === listener) {
      activeAndroidBackListener = null;
    }
    try {
      await listener.unregister();
    } catch {
      // Ignore unregister errors during teardown
    }
  };
}

/**
 * Exits the Android application cleanly via Tauri 2's native `plugin:app|exit`
 * (which calls Android `activity.finish()` with the standard system transition).
 * Never falls back to browser `window.close()`.
 */
export async function exitMobileApp() {
  if (!isNativeTauri()) return false;
  await exitTauriApp(0);
  return true;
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
const FALLBACK_HISTORY_KEY = 'smart_sticky_notes_tauri_dev_history_v1';
const FALLBACK_MAX_HISTORY = 100;

export const DEFAULT_PREFERENCES = {
  theme: 'light',
  weeklyResetDay: 1,
  startMinimized: false,
  launchAtLogin: false,
  enableNotifications: true,
  defaultReminderTime: '09:00',
  notifyScheduledTasks: true,
  backgroundSyncEnabled: true,
  backgroundSyncIntervalMins: 15,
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

function normalizeRecurrence(rec) {
  if (!rec || typeof rec !== 'string') return null;
  const v = rec.trim().toLowerCase();
  if (v === 'daily' || v === 'weekly' || v === 'monthly') return v;
  return null;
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
      { id: 'task-d1', noteId: 'note-daily-1', title: "Review today's top 3 priorities", details: 'Before opening email or chat', position: 0, completed: false, createdAt: now },
      { id: 'task-d2', noteId: 'note-daily-1', title: '90-minute deep focus block', details: '', position: 1, completed: false, createdAt: now },
      { id: 'task-d3', noteId: 'note-daily-1', title: 'Clear inbox & code reviews', details: '', position: 2, completed: false, createdAt: now },
      { id: 'task-w1', noteId: 'note-weekly-1', title: 'Run Linux system updates', details: '', position: 0, completed: false, createdAt: now },
      { id: 'task-w2', noteId: 'note-weekly-1', title: 'Verify dotfiles & notes backup', details: '', position: 1, completed: false, createdAt: now },
      { id: 'task-m1', noteId: 'note-monthly-1', title: 'Review monthly budget & subscriptions', details: '', position: 0, completed: false, createdAt: now },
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
        tasks: (parsed.tasks || []).map((t) => ({
          completed: false,
          scheduleDays: [],
          scheduleDayOfMonth: null,
          scheduleRecurrence: null,
          reminderTime: null,
          reminderEnabled: true,
          ...t,
        })),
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

function readFallbackHistory() {
  try {
    const raw = window.localStorage.getItem(FALLBACK_HISTORY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.undo) && Array.isArray(parsed.redo)) return parsed;
    }
  } catch {
    // Ignore storage read issues
  }
  return { undo: [], redo: [] };
}

function writeFallbackHistory(history) {
  try {
    window.localStorage.setItem(FALLBACK_HISTORY_KEY, JSON.stringify(history));
  } catch {
    // Ignore storage write issues
  }
  notifyFallback('history-changed', buildFallbackHistoryStatus(history));
}

function buildFallbackHistoryStatus(history) {
  const undoTop = history.undo[history.undo.length - 1];
  const redoTop = history.redo[history.redo.length - 1];
  return {
    canUndo: history.undo.length > 0,
    canRedo: history.redo.length > 0,
    undoLabel: undoTop ? undoTop.label : null,
    redoLabel: redoTop ? redoTop.label : null,
    undoCount: history.undo.length,
    redoCount: history.redo.length,
  };
}

function cloneDataSlice(state) {
  return JSON.parse(
    JSON.stringify({
      notes: state.notes,
      tasks: state.tasks,
      completions: state.completions,
    })
  );
}

function recordFallbackHistory(label, affectedNoteId, beforeSlice, afterState) {
  const history = readFallbackHistory();
  history.undo.push({
    label,
    affectedNoteId,
    before: beforeSlice,
    after: cloneDataSlice(afterState),
  });
  if (history.undo.length > FALLBACK_MAX_HISTORY) {
    history.undo.splice(0, history.undo.length - FALLBACK_MAX_HISTORY);
  }
  history.redo = [];
  writeFallbackHistory(history);
}

export const api = {
  async getAllData() {
    if (isNativeTauri()) return invoke('get_all_data');
    return readFallback();
  },

  async createNote(input, openWindow = true) {
    if (isNativeTauri()) return invoke('create_note', { input, openWindow });
    const state = readFallback();
    const before = cloneDataSlice(state);
    const now = new Date().toISOString();
    const id = `note-${Date.now().toString(36)}`;
    const kind = input.kind === 'checklist' ? 'checklist' : 'text';
    const recurrence = kind === 'checklist' ? normalizeRecurrence(input.recurrence) : null;
    const note = {
      id,
      title: input.title.trim(),
      kind,
      content: input.content || '',
      recurrence,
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
          completed: false,
          createdAt: now,
        });
      });
    }
    writeFallback(state);
    const label =
      kind === 'checklist'
        ? recurrence
          ? `Create ${recurrence} checklist`
          : 'Create regular checklist'
        : 'Create note';
    recordFallbackHistory(label, id, before, state);
    return note;
  },

  async updateNote(input) {
    if (isNativeTauri()) return invoke('update_note', { input });
    const state = readFallback();
    const target = state.notes.find((n) => n.id === input.id);
    if (!target) return null;
    const before = cloneDataSlice(state);
    const next = { ...target };
    if (input.title !== undefined) next.title = input.title;
    if (input.content !== undefined) next.content = input.content;
    if (input.recurrence !== undefined && next.kind === 'checklist') {
      next.recurrence = normalizeRecurrence(input.recurrence);
    }
    if (input.color !== undefined) next.color = input.color;
    if (input.pinned !== undefined) next.pinned = input.pinned;
    if (input.archived !== undefined) {
      next.archived = input.archived;
      if (input.archived) next.isHidden = true;
      else if (target.archived) next.isHidden = false;
    }
    if (input.opacity !== undefined) next.opacity = input.opacity;

    const unchanged =
      target.title === next.title &&
      target.content === next.content &&
      target.recurrence === next.recurrence &&
      target.color === next.color &&
      target.pinned === next.pinned &&
      target.archived === next.archived &&
      Math.abs((target.opacity || 0.97) - (next.opacity || 0.97)) <= 0.0001;

    if (unchanged) return target;

    const label =
      target.archived !== next.archived
        ? next.archived
          ? 'Archive note'
          : 'Restore note'
        : target.content !== next.content
          ? 'Edit note text'
          : target.title !== next.title
            ? 'Rename note'
            : target.color !== next.color
              ? 'Change note color'
              : 'Update note';

    Object.assign(target, next, { updatedAt: new Date().toISOString() });
    writeFallback(state);
    recordFallbackHistory(label, target.id, before, state);
    return target;
  },

  async deleteNote(noteId) {
    if (isNativeTauri()) return invoke('delete_note', { noteId });
    const state = readFallback();
    const target = state.notes.find((n) => n.id === noteId);
    if (!target) return;
    const before = cloneDataSlice(state);
    state.notes = state.notes.filter((n) => n.id !== noteId);
    state.tasks = state.tasks.filter((t) => t.noteId !== noteId);
    state.completions = state.completions.filter((c) => c.noteId !== noteId);
    writeFallback(state);
    recordFallbackHistory(
      target.kind === 'checklist' ? 'Delete checklist' : 'Delete note',
      noteId,
      before,
      state
    );
  },

  async createTask(input) {
    if (isNativeTauri()) return invoke('create_task', { input });
    const state = readFallback();
    const before = cloneDataSlice(state);
    const noteTasks = state.tasks.filter((t) => t.noteId === input.noteId);
    const task = {
      id: `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      noteId: input.noteId,
      title: input.title.trim(),
      details: (input.details || '').trim(),
      position: noteTasks.length,
      completed: false,
      scheduleDays: normalizeScheduleDays(input.scheduleDays),
      scheduleDayOfMonth: normalizeDayOfMonth(input.scheduleDayOfMonth),
      scheduleRecurrence: normalizeRecurrence(input.scheduleRecurrence),
      reminderTime: normalizeReminderTime(input.reminderTime),
      reminderEnabled: input.reminderEnabled !== false,
      createdAt: new Date().toISOString(),
    };
    state.tasks.push(task);
    writeFallback(state);
    recordFallbackHistory('Add checklist item', input.noteId, before, state);
    return task;
  },

  async updateTask(input) {
    if (isNativeTauri()) return invoke('update_task', { input });
    const state = readFallback();
    const t = state.tasks.find((item) => item.id === input.id);
    if (!t) return;
    const nextTitle = input.title !== undefined && input.title.trim() ? input.title.trim() : t.title;
    const nextDetails = input.details !== undefined ? input.details.trim() : t.details;
    const nextDays =
      input.scheduleDays !== undefined
        ? normalizeScheduleDays(input.scheduleDays)
        : normalizeScheduleDays(t.scheduleDays);
    const nextDom =
      input.scheduleDayOfMonth !== undefined
        ? normalizeDayOfMonth(input.scheduleDayOfMonth)
        : normalizeDayOfMonth(t.scheduleDayOfMonth);
    const nextRec =
      input.scheduleRecurrence !== undefined
        ? normalizeRecurrence(input.scheduleRecurrence)
        : normalizeRecurrence(t.scheduleRecurrence);
    const nextTime =
      input.reminderTime !== undefined
        ? normalizeReminderTime(input.reminderTime)
        : normalizeReminderTime(t.reminderTime);
    const nextRemEnabled =
      input.reminderEnabled !== undefined
        ? Boolean(input.reminderEnabled)
        : t.reminderEnabled !== false;

    const sameDays =
      JSON.stringify(nextDays) === JSON.stringify(normalizeScheduleDays(t.scheduleDays));
    if (
      nextTitle === t.title &&
      nextDetails === t.details &&
      sameDays &&
      nextDom === normalizeDayOfMonth(t.scheduleDayOfMonth) &&
      nextRec === normalizeRecurrence(t.scheduleRecurrence) &&
      nextTime === normalizeReminderTime(t.reminderTime) &&
      nextRemEnabled === (t.reminderEnabled !== false)
    ) {
      return;
    }
    const before = cloneDataSlice(state);
    t.title = nextTitle;
    t.details = nextDetails;
    t.scheduleDays = nextDays;
    t.scheduleDayOfMonth = nextDom;
    t.scheduleRecurrence = nextRec;
    t.reminderTime = nextTime;
    t.reminderEnabled = nextRemEnabled;
    writeFallback(state);
    recordFallbackHistory('Edit checklist item', t.noteId, before, state);
  },

  async deleteTask(taskId) {
    if (isNativeTauri()) return invoke('delete_task', { taskId });
    const state = readFallback();
    const t = state.tasks.find((item) => item.id === taskId);
    if (!t) return;
    const before = cloneDataSlice(state);
    state.tasks = state.tasks.filter((item) => item.id !== taskId);
    state.completions = state.completions.filter((c) => c.taskId !== taskId);
    writeFallback(state);
    recordFallbackHistory('Delete checklist item', t.noteId, before, state);
  },

  async reorderTasks(noteId, orderedIds) {
    if (isNativeTauri()) return invoke('reorder_tasks', { noteId, orderedIds });
    const state = readFallback();
    const currentOrder = state.tasks
      .filter((t) => t.noteId === noteId)
      .sort((a, b) => a.position - b.position)
      .map((t) => t.id);
    if (
      currentOrder.length === orderedIds.length &&
      currentOrder.every((id, i) => id === orderedIds[i])
    ) {
      return;
    }
    const before = cloneDataSlice(state);
    const map = new Map(orderedIds.map((id, i) => [id, i]));
    state.tasks.forEach((t) => {
      if (t.noteId === noteId && map.has(t.id)) t.position = map.get(t.id);
    });
    writeFallback(state);
    recordFallbackHistory('Reorder checklist items', noteId, before, state);
  },

  async toggleTaskCompletion(noteId, taskId, periodKey) {
    if (isNativeTauri()) return invoke('toggle_task_completion', { noteId, taskId, periodKey });
    const state = readFallback();
    const note = state.notes.find((n) => n.id === noteId);
    const task = state.tasks.find((t) => t.id === taskId);
    if (!note || !task) return false;
    const before = cloneDataSlice(state);

    const effectiveRec = getEffectiveTaskRecurrence(note.recurrence, task);
    const effectiveKey =
      periodKey ||
      getEffectiveTaskPeriodKey(
        note.recurrence,
        task,
        new Date(),
        state.preferences?.weeklyResetDay ?? 1
      );

    // Regular (non-recurring) task with no schedule cadence
    if (!effectiveRec || !effectiveKey) {
      task.completed = !task.completed;
      writeFallback(state);
      recordFallbackHistory(task.completed ? 'Check item' : 'Uncheck item', noteId, before, state);
      return task.completed;
    }

    // Recurring checklist or scheduled task
    const idx = state.completions.findIndex(
      (c) => c.taskId === taskId && c.periodKey === effectiveKey
    );
    if (idx >= 0) {
      state.completions.splice(idx, 1);
      writeFallback(state);
      recordFallbackHistory('Uncheck item', noteId, before, state);
      return false;
    }
    state.completions.push({
      id: `cmp-${taskId}-${effectiveKey}`,
      taskId,
      noteId,
      recurrence: effectiveRec,
      periodKey: effectiveKey,
      taskTitleSnapshot: task.title || 'Task',
      completedAt: new Date().toISOString(),
    });
    writeFallback(state);
    recordFallbackHistory('Check item', noteId, before, state);
    return true;
  },

  async getHistoryStatus() {
    if (isNativeTauri()) return invoke('get_history_status');
    return buildFallbackHistoryStatus(readFallbackHistory());
  },

  async undo() {
    if (isNativeTauri()) return invoke('undo_action');
    const history = readFallbackHistory();
    if (!history.undo.length) {
      return {
        performed: false,
        label: null,
        affectedNoteId: null,
        status: buildFallbackHistoryStatus(history),
      };
    }
    const entry = history.undo.pop();
    history.redo.push(entry);
    const state = readFallback();
    state.notes = entry.before.notes;
    state.tasks = entry.before.tasks;
    state.completions = entry.before.completions;
    writeFallback(state);
    writeFallbackHistory(history);
    notifyFallback('history-applied', {
      action: 'undo',
      affectedNoteId: entry.affectedNoteId,
      label: entry.label,
    });
    return {
      performed: true,
      label: entry.label,
      affectedNoteId: entry.affectedNoteId,
      status: buildFallbackHistoryStatus(history),
    };
  },

  async redo() {
    if (isNativeTauri()) return invoke('redo_action');
    const history = readFallbackHistory();
    if (!history.redo.length) {
      return {
        performed: false,
        label: null,
        affectedNoteId: null,
        status: buildFallbackHistoryStatus(history),
      };
    }
    const entry = history.redo.pop();
    history.undo.push(entry);
    const state = readFallback();
    state.notes = entry.after.notes;
    state.tasks = entry.after.tasks;
    state.completions = entry.after.completions;
    writeFallback(state);
    writeFallbackHistory(history);
    notifyFallback('history-applied', {
      action: 'redo',
      affectedNoteId: entry.affectedNoteId,
      label: entry.label,
    });
    return {
      performed: true,
      label: entry.label,
      affectedNoteId: entry.affectedNoteId,
      status: buildFallbackHistoryStatus(history),
    };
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
    const before = cloneDataSlice(state);
    n.alwaysOnTop = !n.alwaysOnTop;
    writeFallback(state);
    recordFallbackHistory(
      n.alwaysOnTop ? 'Pin note on top' : 'Unpin note from top',
      noteId,
      before,
      state
    );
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
      tasks: (backup.tasks || []).map((t) => ({ completed: false, ...t })),
      completions: backup.completions || [],
      preferences: { ...DEFAULT_PREFERENCES, ...(backup.preferences || {}) },
    });
    writeFallbackHistory({ undo: [], redo: [] });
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
    const due = evaluateDueReminders(readFallback(), new Date(), new Set(), { force: true });
    return due.length;
  },

  async getDueReminders() {
    if (isNativeTauri()) return invoke('get_due_reminders');
    return evaluateDueReminders(readFallback(), new Date(), new Set(), { force: true });
  },

  async checkAndSendReminders(force = true) {
    if (isNativeTauri()) return invoke('check_and_send_reminders', { force: Boolean(force) });
    const due = evaluateDueReminders(readFallback(), new Date(), new Set(), { force: Boolean(force) });
    if (due.length > 0 && typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        const summary = due
          .slice(0, 3)
          .map((d) => `${d.taskTitle} (${d.scheduleLabel})`)
          .join(', ');
        new Notification('Smart Sticky Notes', { body: summary });
      }
    }
    return due;
  },

  async getPlatformInfo() {
    if (isNativeTauri()) return invoke('get_platform_info');
    const isMobilePage =
      typeof window !== 'undefined' &&
      (window.location.pathname.endsWith('/mobile.html') ||
        window.matchMedia?.('(max-width: 640px)').matches);
    return {
      platform: isMobilePage ? 'android' : 'linux',
      isMobile: isMobilePage,
      supportsMultiWindow: !isMobilePage,
      supportsSidebar: !isMobilePage,
      supportsSystemTray: !isMobilePage,
      supportsGlobalShortcut: !isMobilePage,
    };
  },

  async getSyncStatus() {
    if (isNativeTauri()) return invoke('get_sync_status');
    const state = readFallback();
    const deviceKey = 'smart_sticky_notes_fallback_device_v1';
    let device = null;
    try {
      device = JSON.parse(window.localStorage.getItem(deviceKey) || 'null');
    } catch {
      device = null;
    }
    if (!device) {
      const isMobilePage = window.location.pathname.endsWith('/mobile.html');
      device = {
        deviceId: `dev-${Math.random().toString(16).slice(2, 14)}`,
        deviceName: isMobilePage ? 'Android Preview' : 'Linux Desktop Preview',
        platform: isMobilePage ? 'android' : 'linux',
        role: isMobilePage ? 'client' : 'server',
      };
      try {
        window.localStorage.setItem(deviceKey, JSON.stringify(device));
      } catch {
        // Ignore storage errors
      }
    }
    const tracked =
      (state.notes?.length || 0) +
      (state.tasks?.length || 0) +
      (state.completions?.length || 0);
    return {
      protocolImplemented: true,
      state: 'disconnected',
      stateLabel: 'Disconnected (run native Tauri app for LAN sync)',
      connectionStatus: 'Not paired',
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      platform: device.platform,
      role: device.role,
      pairedPeerId: null,
      pairedPeerName: null,
      pairedPeerHost: null,
      pairedPeerPort: null,
      initialSyncCompleted: false,
      autoSyncEnabled: true,
      lastSyncAt: null,
      trackedEntities: tracked,
      tombstoneCount: 0,
      latestChangeSeq: tracked,
      pendingChanges: tracked,
      conflictCount: 0,
      protocolVersion: 2,
      serverHost: device.role === 'server' ? '127.0.0.1' : null,
      serverPort: device.role === 'server' ? 45821 : null,
      progressMessage: null,
      lastError: null,
    };
  },

  async updateDeviceName(deviceName) {
    if (isNativeTauri()) return invoke('update_device_name', { deviceName });
    const status = await this.getSyncStatus();
    const trimmed = String(deviceName || '').trim();
    if (trimmed) {
      status.deviceName = trimmed;
      try {
        window.localStorage.setItem(
          'smart_sticky_notes_fallback_device_v1',
          JSON.stringify({
            deviceId: status.deviceId,
            deviceName: trimmed,
            platform: status.platform,
            role: status.role,
          })
        );
      } catch {
        // Ignore storage errors
      }
    }
    return status;
  },

  // ---- Phase 2 Bidirectional LAN Synchronization Commands ----

  async getSyncServerInfo() {
    if (isNativeTauri()) return invoke('get_sync_server_info');
    return {
      running: false,
      host: '127.0.0.1',
      port: 45821,
      mdnsActive: false,
      activePairing: null,
      pendingRequests: [],
    };
  },

  async startPairingSession() {
    if (isNativeTauri()) return invoke('start_pairing_session');
    throw new Error('LAN pairing server requires running the native Linux Tauri app.');
  },

  async cancelPairingSession() {
    if (isNativeTauri()) return invoke('cancel_pairing_session');
  },

  async approvePairingRequest(requestId) {
    if (isNativeTauri()) return invoke('approve_pairing_request', { requestId });
    throw new Error('Native Tauri runtime required.');
  },

  async rejectPairingRequest(requestId) {
    if (isNativeTauri()) return invoke('reject_pairing_request', { requestId });
  },

  async discoverLanPeers() {
    if (isNativeTauri()) return invoke('discover_lan_peers');
    return [];
  },

  async requestDevicePairing(host, port, pairingCode, sessionId = null) {
    if (isNativeTauri()) {
      return invoke('request_device_pairing', {
        host,
        port: Number(port),
        pairingCode: String(pairingCode),
        sessionId,
      });
    }
    throw new Error('LAN pairing requires running the native Android or Linux Tauri app.');
  },

  async pollPairingStatus() {
    if (isNativeTauri()) return invoke('poll_pairing_status');
    return { status: 'expired', peerDeviceId: null, peerName: null, host: null, port: null };
  },

  async previewInitialSync(peerDeviceId, strategy) {
    if (isNativeTauri()) return invoke('preview_initial_sync', { peerDeviceId, strategy });
    throw new Error('Native Tauri runtime required.');
  },

  async executeInitialSync(peerDeviceId, strategy, resolutions = []) {
    if (isNativeTauri()) {
      return invoke('execute_initial_sync', { peerDeviceId, strategy, resolutions });
    }
    throw new Error('Native Tauri runtime required.');
  },

  async cancelInitialSync() {
    if (isNativeTauri()) return invoke('cancel_initial_sync');
    return this.getSyncStatus();
  },

  async triggerSyncNow(peerDeviceId = null) {
    if (isNativeTauri()) return invoke('trigger_sync_now', { peerDeviceId });
    throw new Error('LAN synchronization requires running the native Tauri app.');
  },

  async setAutoSyncEnabled(enabled) {
    if (isNativeTauri()) return invoke('set_auto_sync_enabled', { enabled: Boolean(enabled) });
    return this.getSyncStatus();
  },

  async getSyncPeers() {
    if (isNativeTauri()) return invoke('get_sync_peers');
    return [];
  },

  async revokeSyncPeer(peerDeviceId) {
    if (isNativeTauri()) return invoke('revoke_sync_peer', { peerDeviceId });
    return this.getSyncStatus();
  },

  async getSyncHistory(limit = 40) {
    if (isNativeTauri()) return invoke('get_sync_history', { limit });
    return [];
  },

  async getSyncBackups() {
    if (isNativeTauri()) return invoke('get_sync_backups');
    return [];
  },

  async restoreSyncBackup(backupId) {
    if (isNativeTauri()) return invoke('restore_sync_backup', { backupId });
    throw new Error('Native Tauri runtime required.');
  },

  async getSyncConflicts() {
    if (isNativeTauri()) return invoke('get_sync_conflicts');
    return [];
  },

  async resolveSyncConflict(conflictId, choice, manual = null) {
    if (isNativeTauri()) {
      return invoke('resolve_sync_conflict', { conflictId, choice, manual });
    }
    throw new Error('Native Tauri runtime required.');
  },
};

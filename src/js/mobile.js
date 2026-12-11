/**
 * Smart Sticky Notes — Touch-First Android Mobile Controller (Vanilla JavaScript).
 * Shares the Tauri 2 Rust + SQLite backend and recurrence engine with Linux Desktop.
 */
import {
  api,
  DEFAULT_PREFERENCES,
  exitMobileApp,
  onAppEvent,
  registerAndroidBackHandler,
} from './api.js';
import { createMobileBackController, EXIT_TOAST_MESSAGE } from './mobile-back-nav.js';
import {
  formatOrdinalDay,
  formatTaskScheduleLabel,
  getEffectiveTaskPeriodKey,
  getRecentPeriods,
  getResetCountdown,
  hasExplicitTaskSchedule,
  isTaskCompletedForDate,
  isTaskScheduledForDate,
  normalizeDayOfMonth,
  normalizeScheduleDays,
  WEEKDAY_NAMES,
  WEEKDAY_SHORT,
} from './recurrence.js';
import {
  formatSyncTimestamp,
  parsePairingQrPayload,
  renderInitialWizardHtml,
  renderPeersListHtml,
  renderPersistedConflictsHtml,
  renderSyncBackupsHtml,
  renderSyncHistoryHtml,
  shortMobileSyncLabel,
  syncStatusTone,
} from './sync-ui.js';

const COLOR_OPTIONS = [
  { id: 'paper', label: 'Paper' },
  { id: 'butter', label: 'Butter' },
  { id: 'sage', label: 'Sage' },
  { id: 'sky', label: 'Sky' },
  { id: 'rose', label: 'Blush' },
  { id: 'lavender', label: 'Mist' },
];

const RECURRENCE_META = {
  none: {
    title: 'New Regular Checklist',
    placeholder: 'e.g., Project Tasks or Packing List',
    hint: 'Standalone checklist with no schedule. Checked items stay completed permanently and never auto-reset.',
  },
  daily: {
    title: 'New Daily Checklist',
    placeholder: 'e.g., Daily Essentials',
    hint: 'Resets automatically every day at midnight and records completion history.',
  },
  weekly: {
    title: 'New Weekly Checklist',
    placeholder: 'e.g., Weekly Maintenance',
    hint: 'Resets automatically each week on your configured reset day and records completion history.',
  },
  monthly: {
    title: 'New Monthly Checklist',
    placeholder: 'e.g., Monthly Reset',
    hint: 'Resets automatically on the 1st of every month and records completion history.',
  },
};

function emptyScheduleDraft() {
  return {
    mode: 'none', // none | weekdays | monthly
    days: [],
    dayOfMonth: 1,
    reminderTime: '',
    reminderEnabled: true,
  };
}

function scheduleDraftFromTask(task) {
  const days = normalizeScheduleDays(task?.scheduleDays);
  const dom = normalizeDayOfMonth(task?.scheduleDayOfMonth);
  return {
    mode: days.length > 0 ? 'weekdays' : dom !== null ? 'monthly' : 'none',
    days,
    dayOfMonth: dom ?? 1,
    reminderTime: task?.reminderTime || '',
    reminderEnabled: task?.reminderEnabled !== false,
  };
}

function schedulePayloadFromDraft(draft) {
  const reminderTime = draft.reminderTime ? draft.reminderTime.trim() : null;
  const reminderEnabled = draft.reminderEnabled !== false;
  if (draft.mode === 'weekdays') {
    return {
      scheduleDays: normalizeScheduleDays(draft.days),
      scheduleDayOfMonth: null,
      scheduleRecurrence: null,
      reminderTime,
      reminderEnabled,
    };
  }
  if (draft.mode === 'monthly') {
    return {
      scheduleDays: [],
      scheduleDayOfMonth: normalizeDayOfMonth(draft.dayOfMonth) ?? 1,
      scheduleRecurrence: 'monthly',
      reminderTime,
      reminderEnabled,
    };
  }
  return {
    scheduleDays: [],
    scheduleDayOfMonth: null,
    scheduleRecurrence: null,
    reminderTime,
    reminderEnabled,
  };
}

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  systemInfo: null,
  syncStatus: null,
  syncPeers: [],
  syncHistory: [],
  syncBackups: [],
  syncConflicts: [],
  historyStatus: {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    undoCount: 0,
    redoCount: 0,
  },
  activeTab: 'notes', // notes | checklists | history | settings
  openNoteId: null,
  searchQuery: '',
  notesFilter: 'all', // all | text | regular | daily | weekly | monthly
  checklistsFilter: 'all', // all | today | regular | daily | weekly | monthly
  historyRecurrence: 'daily', // daily | weekly | monthly
  editorTaskFilter: 'all', // all | today | pending | completed
  editingTaskId: null,
  editScheduleDraft: emptyScheduleDraft(),
  showColorDrawer: false,
  showAddDetails: false,
  showAddSchedule: false,
  addScheduleDraft: emptyScheduleDraft(),
  sheetKind: 'checklist',
  sheetRecurrence: 'daily',
  sheetColor: 'butter',
};

// DOM References
const mainEl = document.getElementById('mobile-main');
const backBtn = document.getElementById('btn-mobile-back');
const brandMark = document.getElementById('mobile-brand-mark');
const headerTitle = document.getElementById('mobile-header-title');
const undoBtn = document.getElementById('btn-mobile-undo');
const redoBtn = document.getElementById('btn-mobile-redo');
const syncTriggerBtn = document.getElementById('btn-mobile-sync');
const syncLabelEl = document.getElementById('mobile-sync-label');
const fabBar = document.getElementById('mobile-fab-bar');
const navBar = document.getElementById('mobile-nav');
const createSheet = document.getElementById('mobile-create-sheet');
const createForm = document.getElementById('mobile-create-form');
const pairSheet = document.getElementById('mobile-pair-sheet');
const pairBody = document.getElementById('mobile-pair-body');
const wizardSheet = document.getElementById('mobile-wizard-sheet');
const wizardBody = document.getElementById('mobile-wizard-body');
const toastEl = document.getElementById('mobile-toast');
const importInput = document.getElementById('mobile-import-input');

let toastTimer = null;
let activeToastMessage = '';
let historyActionInFlight = false;
let titleSaveTimer = null;
let contentSaveTimer = null;
let pendingTitleDraft = null;
let pendingContentDraft = null;
let pendingEditorNoteId = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, durationMs = 2500) {
  if (!toastEl) return;
  activeToastMessage = msg;
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove('visible');
    activeToastMessage = '';
  }, durationMs);
}

function hideToastIfMatching(msg) {
  if (!toastEl || activeToastMessage !== msg) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  toastEl.classList.remove('visible');
  activeToastMessage = '';
}

function applyTheme() {
  const isDark = state.preferences.theme === 'dark';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', isDark ? '#14171c' : '#f6f7f9');
  }
}

function formatRecurrenceLabel(note) {
  if (note.kind !== 'checklist') return 'Sticky Note';
  if (!note.recurrence) return 'Regular Checklist';
  return `${note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)} Checklist`;
}

function getCompletedSet(note, now = new Date()) {
  if (note.kind !== 'checklist') return new Set();
  const set = new Set();
  for (const t of state.tasks) {
    if (
      t.noteId === note.id &&
      isTaskCompletedForDate(note, t, state.completions, state.preferences.weeklyResetDay, now)
    ) {
      set.add(t.id);
    }
  }
  return set;
}

function renderMobileScheduleEditorHtml(scope, draft) {
  const defaultTime = state.preferences.defaultReminderTime || '09:00';
  const dayOptions = Array.from({ length: 31 }, (_, i) => i + 1)
    .map(
      (d) =>
        `<option value="${d}" ${Number(draft.dayOfMonth) === d ? 'selected' : ''}>${formatOrdinalDay(d)} of every month</option>`
    )
    .join('');

  return `
    <div class="m-schedule-box" data-m-sched-scope="${scope}">
      <div class="segmented three">
        <button type="button" class="seg-opt ${draft.mode === 'none' ? 'active' : ''}" data-m-sched-scope="${scope}" data-m-sched-mode="none">No Schedule</button>
        <button type="button" class="seg-opt ${draft.mode === 'weekdays' ? 'active' : ''}" data-m-sched-scope="${scope}" data-m-sched-mode="weekdays">Days</button>
        <button type="button" class="seg-opt ${draft.mode === 'monthly' ? 'active' : ''}" data-m-sched-scope="${scope}" data-m-sched-mode="monthly">Monthly</button>
      </div>
      ${
        draft.mode === 'weekdays'
          ? `
        <div class="m-weekday-grid">
          ${WEEKDAY_SHORT.map(
            (label, idx) => `
            <button
              type="button"
              class="m-weekday-chip ${draft.days.includes(idx) ? 'selected' : ''}"
              data-m-sched-scope="${scope}"
              data-m-sched-day="${idx}"
              aria-pressed="${draft.days.includes(idx)}"
            >${label}</button>
          `
          ).join('')}
        </div>
      `
          : ''
      }
      ${
        draft.mode === 'monthly'
          ? `
        <select class="m-select" style="width: 100%;" data-m-sched-scope="${scope}" data-m-sched-dom aria-label="Monthly day">
          ${dayOptions}
        </select>
      `
          : ''
      }
      <div class="m-sched-reminder-row">
        <label class="m-sched-time-label">
          <span>Remind at</span>
          <input
            type="time"
            class="m-sched-time-input"
            data-m-sched-scope="${scope}"
            data-m-sched-time
            value="${escapeHtml(draft.reminderTime || '')}"
            title="Default: ${escapeHtml(defaultTime)}"
          />
        </label>
        <label class="m-sched-notify-label">
          <input
            type="checkbox"
            class="m-switch"
            data-m-sched-scope="${scope}"
            data-m-sched-notify
            ${draft.reminderEnabled !== false ? 'checked' : ''}
          />
          <span>Notify</span>
        </label>
      </div>
    </div>
  `;
}

function getNoteTasks(noteId) {
  return state.tasks
    .filter((t) => t.noteId === noteId)
    .sort((a, b) => a.position - b.position);
}

function computeRecurrenceTotals(rec) {
  const recNotes = state.notes.filter(
    (n) => !n.archived && n.kind === 'checklist' && n.recurrence === rec
  );
  let done = 0;
  let total = 0;
  for (const n of recNotes) {
    const nTasks = getNoteTasks(n.id);
    const doneSet = getCompletedSet(n);
    total += nTasks.length;
    done += nTasks.filter((t) => doneSet.has(t.id)).length;
  }
  return { done, total };
}

function syncHistoryButtons() {
  const st = state.historyStatus;
  if (undoBtn) {
    undoBtn.disabled = !st.canUndo;
    undoBtn.title = st.canUndo
      ? `Undo: ${st.undoLabel || 'last action'} (Ctrl+Z)`
      : 'Nothing to undo (Ctrl+Z)';
  }
  if (redoBtn) {
    redoBtn.disabled = !st.canRedo;
    redoBtn.title = st.canRedo
      ? `Redo: ${st.redoLabel || 'last action'} (Ctrl+Y / Ctrl+Shift+Z)`
      : 'Nothing to redo (Ctrl+Y / Ctrl+Shift+Z)';
  }
}

function syncHeaderSyncIndicator() {
  const s = state.syncStatus;
  if (!syncLabelEl || !syncTriggerBtn) return;
  syncLabelEl.textContent = shortMobileSyncLabel(s);
  const label = s?.stateLabel || 'Disconnected';
  syncTriggerBtn.title = `Sync status: ${label} — tap to open sync settings`;
  syncTriggerBtn.setAttribute('aria-label', `Synchronization status: ${label}`);
}

function clearPendingTimers() {
  clearTimeout(titleSaveTimer);
  clearTimeout(contentSaveTimer);
  titleSaveTimer = null;
  contentSaveTimer = null;
}

async function flushPendingEdits({ commitDraftNewTask = false } = {}) {
  clearPendingTimers();
  const noteId = pendingEditorNoteId || state.openNoteId;
  if (!noteId) {
    pendingTitleDraft = null;
    pendingContentDraft = null;
    pendingEditorNoteId = null;
    return;
  }
  const current = state.notes.find((n) => n.id === noteId);
  if (!current) {
    pendingTitleDraft = null;
    pendingContentDraft = null;
    pendingEditorNoteId = null;
    return;
  }

  // Also capture any live unsaved DOM input values if the editor is currently mounted.
  const editorMounted = state.openNoteId === noteId && Boolean(mainEl);
  let effectiveTitleDraft = pendingTitleDraft;
  let effectiveContentDraft = pendingContentDraft;

  if (editorMounted) {
    const titleEl = mainEl.querySelector('#editor-title-input');
    if (effectiveTitleDraft === null && titleEl && titleEl.value !== (current.title || '')) {
      effectiveTitleDraft = titleEl.value;
    }
    const contentEl = mainEl.querySelector('#editor-textarea');
    if (effectiveContentDraft === null && contentEl && contentEl.value !== (current.content || '')) {
      effectiveContentDraft = contentEl.value;
    }
  }

  const patch = { id: noteId };
  let hasChanges = false;

  if (effectiveTitleDraft !== null) {
    const nextTitle = effectiveTitleDraft.trim() || 'Untitled Note';
    if (nextTitle !== current.title) {
      patch.title = nextTitle;
      hasChanges = true;
    }
    pendingTitleDraft = null;
  }

  if (effectiveContentDraft !== null) {
    if (effectiveContentDraft !== (current.content || '')) {
      patch.content = effectiveContentDraft;
      hasChanges = true;
    }
    pendingContentDraft = null;
  }

  pendingEditorNoteId = null;

  let persistedAny = false;

  if (hasChanges) {
    await api.updateNote(patch);
    persistedAny = true;
  }

  // Preserve inline checklist item edits if an item edit form is open when leaving the editor.
  if (editorMounted && current.kind === 'checklist' && state.editingTaskId) {
    const editForm = mainEl.querySelector('[data-edit-task-form]');
    if (editForm) {
      const taskId = editForm.getAttribute('data-edit-task-form') || state.editingTaskId;
      const titleVal = editForm.querySelector('input[name="title"]')?.value?.trim() || '';
      const detailsVal = editForm.querySelector('input[name="details"]')?.value?.trim() || '';
      const schedulePatch = schedulePayloadFromDraft(state.editScheduleDraft);
      const existingTask = state.tasks.find((t) => t.id === taskId);
      if (existingTask && titleVal) {
        await api.updateTask({
          id: taskId,
          title: titleVal,
          details: detailsVal,
          ...schedulePatch,
        });
        persistedAny = true;
      }
    }
  }

  // When leaving a checklist editor, also preserve any non-empty item typed in the quick-add box.
  if (commitDraftNewTask && editorMounted && current.kind === 'checklist') {
    const newTaskInput = mainEl.querySelector('#editor-new-task-input');
    const newTaskDetails = mainEl.querySelector('#editor-new-task-details');
    const draftTitle = newTaskInput ? newTaskInput.value.trim() : '';
    const draftDetails = newTaskDetails ? newTaskDetails.value.trim() : '';
    if (draftTitle) {
      await api.createTask({
        noteId,
        title: draftTitle,
        details: draftDetails,
        ...schedulePayloadFromDraft(state.addScheduleDraft),
      });
      if (newTaskInput) newTaskInput.value = '';
      if (newTaskDetails) newTaskDetails.value = '';
      state.addScheduleDraft = emptyScheduleDraft();
      state.showAddSchedule = false;
      persistedAny = true;
    }
  }

  if (persistedAny) {
    await refreshData({ preserveEditorInputs: true });
    await refreshHistoryStatus();
  }
}

async function refreshHistoryStatus() {
  try {
    const status = await api.getHistoryStatus();
    if (status) {
      state.historyStatus = status;
      syncHistoryButtons();
    }
  } catch (err) {
    console.warn('[mobile] failed to refresh history status:', err);
  }
}

async function refreshMeta() {
  try {
    const [sys, sync, peers, history, backups, conflicts] = await Promise.all([
      api.getSystemInfo(),
      api.getSyncStatus(),
      api.getSyncPeers().catch(() => []),
      api.getSyncHistory(25).catch(() => []),
      api.getSyncBackups().catch(() => []),
      api.getSyncConflicts().catch(() => []),
    ]);
    state.systemInfo = sys;
    state.syncStatus = sync;
    state.syncPeers = Array.isArray(peers) ? peers : [];
    state.syncHistory = Array.isArray(history) ? history : [];
    state.syncBackups = Array.isArray(backups) ? backups : [];
    state.syncConflicts = Array.isArray(conflicts) ? conflicts : [];
    syncHeaderSyncIndicator();
  } catch (err) {
    console.warn('[mobile] failed to refresh platform/sync metadata:', err);
  }
}

async function refreshData({ forceSyncEditor = false, preserveEditorInputs = false } = {}) {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...state.preferences, ...(data.preferences || {}) };
  applyTheme();

  if (state.openNoteId) {
    const stillExists = state.notes.some((n) => n.id === state.openNoteId);
    if (!stillExists) {
      clearPendingTimers();
      pendingTitleDraft = null;
      pendingContentDraft = null;
      pendingEditorNoteId = null;
      state.openNoteId = null;
      state.editingTaskId = null;
      state.showColorDrawer = false;
    }
  }

  if (state.activeTab === 'settings' && !state.openNoteId) {
    await refreshMeta();
  }

  if (preserveEditorInputs && state.openNoteId && !forceSyncEditor) {
    // Avoid disrupting active cursor inside text inputs during debounced autosave
    const active = document.activeElement;
    if (
      active &&
      (active.id === 'editor-title-input' || active.id === 'editor-textarea')
    ) {
      return;
    }
  }

  render({ forceSyncEditor });
}

async function performUndo() {
  if (historyActionInFlight) return;
  historyActionInFlight = true;
  try {
    await flushPendingEdits();
    const res = await api.undo();
    if (res?.status) {
      state.historyStatus = res.status;
      syncHistoryButtons();
    }
    if (res?.performed) {
      await refreshData({ forceSyncEditor: true });
      await refreshMeta();
      showToast(`Undid: ${res.label || 'action'}`);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Undo failed.');
  } finally {
    historyActionInFlight = false;
  }
}

async function performRedo() {
  if (historyActionInFlight) return;
  historyActionInFlight = true;
  try {
    await flushPendingEdits();
    const res = await api.redo();
    if (res?.status) {
      state.historyStatus = res.status;
      syncHistoryButtons();
    }
    if (res?.performed) {
      await refreshData({ forceSyncEditor: true });
      await refreshMeta();
      showToast(`Redid: ${res.label || 'action'}`);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Redo failed.');
  } finally {
    historyActionInFlight = false;
  }
}

async function openEditor(noteId) {
  backController.notifyLeftHome();
  await flushPendingEdits({ commitDraftNewTask: true });
  state.openNoteId = noteId;
  state.editorTaskFilter = 'all';
  state.editingTaskId = null;
  state.editScheduleDraft = emptyScheduleDraft();
  state.showColorDrawer = false;
  state.showAddDetails = false;
  state.showAddSchedule = false;
  state.addScheduleDraft = emptyScheduleDraft();
  render({ forceSyncEditor: true });
}

async function closeEditor() {
  const openNote = state.openNoteId
    ? state.notes.find((n) => n.id === state.openNoteId) || { id: state.openNoteId, kind: null }
    : null;
  await flushPendingEdits({ commitDraftNewTask: true });
  const targetTab = openNote ? backController.prepareEditorReturn(openNote) : state.activeTab;
  state.openNoteId = null;
  state.editingTaskId = null;
  state.editScheduleDraft = emptyScheduleDraft();
  state.showColorDrawer = false;
  state.showAddDetails = false;
  state.showAddSchedule = false;
  state.addScheduleDraft = emptyScheduleDraft();
  if (targetTab === 'settings') {
    await refreshMeta();
  }
  render();
}

function syncChrome() {
  const inEditor = Boolean(state.openNoteId);
  backBtn?.classList.toggle('hidden', !inEditor);
  brandMark?.classList.toggle('hidden', inEditor);
  mainEl?.classList.toggle('editor-mode', inEditor);
  mainEl?.classList.toggle('settings-mode', !inEditor && state.activeTab === 'settings');

  if (inEditor) {
    const note = state.notes.find((n) => n.id === state.openNoteId);
    if (headerTitle) {
      headerTitle.textContent = note ? formatRecurrenceLabel(note) : 'Note';
    }
    fabBar?.classList.add('hidden');
    navBar?.classList.add('hidden');
  } else {
    const titles = {
      notes: 'Sticky Notes',
      checklists: 'Checklists',
      history: 'History',
      settings: 'Settings',
    };
    if (headerTitle) {
      headerTitle.textContent = titles[state.activeTab] || 'Sticky Notes';
    }
    const showCreateBar = state.activeTab === 'notes' || state.activeTab === 'checklists';
    fabBar?.classList.toggle('hidden', !showCreateBar);
    navBar?.classList.remove('hidden');

    document.querySelectorAll('#mobile-nav .nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === state.activeTab);
    });
  }
}

function renderNoteCard(note, { inlineTasks = false } = {}) {
  const now = new Date();
  const isChecklist = note.kind === 'checklist';
  const noteTasks = isChecklist ? getNoteTasks(note.id) : [];
  const doneSet = isChecklist ? getCompletedSet(note, now) : new Set();
  const done = noteTasks.filter((t) => doneSet.has(t.id)).length;
  const total = noteTasks.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const dueTodayPending = isChecklist
    ? noteTasks.filter(
        (t) =>
          hasExplicitTaskSchedule(t) &&
          !doneSet.has(t.id) &&
          isTaskScheduledForDate(note.recurrence, t, now, state.preferences.weeklyResetDay)
      ).length
    : 0;

  const metaParts = [];
  if (isChecklist) {
    metaParts.push(
      note.recurrence
        ? note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)
        : 'Regular'
    );
    metaParts.push(`${done}/${total} done`);
    if (dueTodayPending > 0) {
      metaParts.push(`${dueTodayPending} due today`);
    }
    if (note.recurrence) {
      metaParts.push(getResetCountdown(note.recurrence, state.preferences.weeklyResetDay, now));
    }
  } else {
    metaParts.push('Note');
  }
  if (note.pinned) metaParts.push('Pinned');

  let bodyHtml = '';
  if (isChecklist) {
    bodyHtml += `<div class="m-bar-track"><div class="m-bar-fill" style="width: ${pct}%;"></div></div>`;
    if (inlineTasks && noteTasks.length > 0) {
      const previewItems = noteTasks.slice(0, 3);
      bodyHtml += `
        <div class="m-card-tasks-preview">
          ${previewItems
            .map((t) => {
              const checked = doneSet.has(t.id);
              const schedLabel = formatTaskScheduleLabel(t);
              return `
                <button
                  type="button"
                  class="m-inline-task"
                  data-quick-toggle-note="${escapeHtml(note.id)}"
                  data-quick-toggle-task="${escapeHtml(t.id)}"
                >
                  <span class="m-check-box small ${checked ? 'checked' : ''}" aria-hidden="true">
                    ${
                      checked
                        ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
                        : ''
                    }
                  </span>
                  <span class="m-inline-task-text ${checked ? 'done' : ''}">${escapeHtml(t.title)}</span>
                  ${schedLabel ? `<span class="m-inline-sched-chip">${escapeHtml(schedLabel)}</span>` : ''}
                </button>
              `;
            })
            .join('')}
          ${
            noteTasks.length > 3
              ? `<div class="m-card-more">+${noteTasks.length - 3} more item${noteTasks.length - 3 === 1 ? '' : 's'} · Tap to open</div>`
              : ''
          }
        </div>
      `;
    } else if (!inlineTasks && noteTasks.length > 0) {
      const firstUnchecked = noteTasks.find((t) => !doneSet.has(t.id)) || noteTasks[0];
      bodyHtml += `<p class="m-card-preview">${escapeHtml(firstUnchecked.title)}${
        noteTasks.length > 1 ? ` (+${noteTasks.length - 1} more)` : ''
      }</p>`;
    } else {
      bodyHtml += `<p class="m-card-preview">Tap to add checklist items</p>`;
    }
  } else if (note.content && note.content.trim()) {
    bodyHtml = `<p class="m-card-preview">${escapeHtml(note.content.trim())}</p>`;
  } else {
    bodyHtml = `<p class="m-card-preview">Tap to write...</p>`;
  }

  return `
    <article class="m-note-card" data-color="${escapeHtml(note.color || 'paper')}" data-open-note="${escapeHtml(note.id)}">
      <div class="m-card-head">
        <h3 class="m-card-title">${escapeHtml(note.title || 'Untitled')}</h3>
      </div>
      <div class="m-card-meta">${escapeHtml(metaParts.join(' · '))}</div>
      ${bodyHtml}
    </article>
  `;
}

function bindCardEvents() {
  // Inline checklist quick-toggle (without opening editor)
  mainEl.querySelectorAll('[data-quick-toggle-task]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const noteId = btn.getAttribute('data-quick-toggle-note');
      const taskId = btn.getAttribute('data-quick-toggle-task');
      const note = state.notes.find((n) => n.id === noteId);
      const task = state.tasks.find((t) => t.id === taskId);
      if (!note) return;
      const periodKey =
        getEffectiveTaskPeriodKey(
          note.recurrence,
          task,
          new Date(),
          state.preferences.weeklyResetDay
        ) || '';
      await api.toggleTaskCompletion(noteId, taskId, periodKey);
      await refreshData();
      await refreshHistoryStatus();
    });
  });

  // Tap card to open full-screen editor
  mainEl.querySelectorAll('[data-open-note]').forEach((card) => {
    card.addEventListener('click', () => {
      const noteId = card.getAttribute('data-open-note');
      if (noteId) openEditor(noteId);
    });
  });
}

function renderNotesTab() {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.notes
    .filter((n) => !n.archived)
    .filter((n) => {
      if (state.notesFilter === 'text') return n.kind === 'text';
      if (state.notesFilter === 'regular') return n.kind === 'checklist' && !n.recurrence;
      if (['daily', 'weekly', 'monthly'].includes(state.notesFilter)) {
        return n.kind === 'checklist' && n.recurrence === state.notesFilter;
      }
      return true;
    })
    .filter((n) => {
      if (!q) return true;
      if (
        (n.title || '').toLowerCase().includes(q) ||
        (n.content || '').toLowerCase().includes(q)
      ) {
        return true;
      }
      return state.tasks.some(
        (t) =>
          t.noteId === n.id &&
          ((t.title || '').toLowerCase().includes(q) ||
            (t.details || '').toLowerCase().includes(q))
      );
    });

  const filters = [
    { id: 'all', label: 'All' },
    { id: 'text', label: 'Notes' },
    { id: 'regular', label: 'Regular' },
    { id: 'daily', label: 'Daily' },
    { id: 'weekly', label: 'Weekly' },
    { id: 'monthly', label: 'Monthly' },
  ];

  mainEl.innerHTML = `
    <form id="quick-note-form" class="quick-capture-card">
      <input
        id="quick-note-input"
        class="quick-capture-input"
        type="text"
        placeholder="Quick note..."
        autocomplete="off"
        aria-label="Quick note title or thought"
      />
      <button type="submit" class="quick-capture-submit">Add</button>
    </form>

    <div class="search-wrap">
      <svg class="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.3-4.3" />
      </svg>
      <input
        id="m-search-input"
        class="m-search-input"
        type="search"
        value="${escapeHtml(state.searchQuery)}"
        placeholder="Search notes & checklist items..."
        aria-label="Search notes and checklist items"
      />
    </div>

    <div class="filter-strip" role="tablist" aria-label="Filter notes">
      ${filters
        .map(
          (f) => `
        <button
          type="button"
          class="filter-btn ${state.notesFilter === f.id ? 'active' : ''}"
          data-notes-filter="${f.id}"
        >${f.label}</button>
      `
        )
        .join('')}
    </div>

    ${
      filtered.length === 0
        ? `<div class="empty-state">No notes match this filter.<br />Use Quick note above or tap <strong>New Note</strong> / <strong>New Checklist</strong> below.</div>`
        : `<div class="m-cards-grid">
            ${filtered.map((n) => renderNoteCard(n, { inlineTasks: false })).join('')}
          </div>`
    }
  `;

  // Quick capture submission
  const quickForm = mainEl.querySelector('#quick-note-form');
  quickForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = mainEl.querySelector('#quick-note-input');
    const text = input ? input.value.trim() : '';
    if (!text) return;
    const title = text.length > 48 ? `${text.slice(0, 48).trim()}…` : text;
    const content = text.length > 48 ? text : '';
    await api.createNote(
      {
        title,
        kind: 'text',
        content,
        recurrence: null,
        color: 'butter',
        pinned: false,
        alwaysOnTop: false,
        initialTasks: [],
      },
      false
    );
    if (input) input.value = '';
    await refreshData();
    await refreshHistoryStatus();
    showToast('Quick note saved.');
  });

  // Search input preserving cursor position
  const searchInput = mainEl.querySelector('#m-search-input');
  searchInput?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    render();
    const nextInput = mainEl.querySelector('#m-search-input');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  });

  // Filter buttons
  mainEl.querySelectorAll('[data-notes-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.notesFilter = btn.getAttribute('data-notes-filter') || 'all';
      render();
    });
  });

  bindCardEvents();
}

function renderChecklistsTab() {
  const now = new Date();
  const daily = computeRecurrenceTotals('daily');
  const weekly = computeRecurrenceTotals('weekly');
  const monthly = computeRecurrenceTotals('monthly');

  const checklists = state.notes
    .filter((n) => !n.archived && n.kind === 'checklist')
    .filter((n) => {
      if (state.checklistsFilter === 'today') {
        const nTasks = getNoteTasks(n.id);
        return nTasks.some((t) =>
          isTaskScheduledForDate(n.recurrence, t, now, state.preferences.weeklyResetDay)
        );
      }
      if (state.checklistsFilter === 'regular') return !n.recurrence;
      if (['daily', 'weekly', 'monthly'].includes(state.checklistsFilter)) {
        return n.recurrence === state.checklistsFilter;
      }
      return true;
    });

  const filters = [
    { id: 'all', label: 'All' },
    { id: 'today', label: 'Today' },
    { id: 'regular', label: 'Regular' },
    { id: 'daily', label: 'Daily' },
    { id: 'weekly', label: 'Weekly' },
    { id: 'monthly', label: 'Monthly' },
  ];

  mainEl.innerHTML = `
    <section class="m-progress-strip" aria-label="Recurring checklist progress">
      ${[
        { id: 'daily', label: 'Daily', stats: daily },
        { id: 'weekly', label: 'Weekly', stats: weekly },
        { id: 'monthly', label: 'Monthly', stats: monthly },
      ]
        .map(
          (item) => `
        <button
          type="button"
          class="m-progress-card ${state.checklistsFilter === item.id ? 'active-filter' : ''}"
          data-progress-filter="${item.id}"
        >
          <div class="m-progress-top">
            <span class="m-progress-label">${item.label}</span>
          </div>
          <div class="m-progress-count tabular">${item.stats.done}/${item.stats.total}</div>
          <div class="m-progress-reset">${escapeHtml(
            getResetCountdown(item.id, state.preferences.weeklyResetDay, now)
          )}</div>
        </button>
      `
        )
        .join('')}
    </section>

    <div class="filter-strip" role="tablist" aria-label="Filter checklists">
      ${filters
        .map(
          (f) => `
        <button
          type="button"
          class="filter-btn ${state.checklistsFilter === f.id ? 'active' : ''}"
          data-checklists-filter="${f.id}"
        >${f.label}</button>
      `
        )
        .join('')}
    </div>

    ${
      checklists.length === 0
        ? `<div class="empty-state">No checklists in this category yet.<br />Tap <strong>New Checklist</strong> below to create a Regular, Daily, Weekly, or Monthly checklist.</div>`
        : `<div class="m-cards-grid">
            ${checklists.map((n) => renderNoteCard(n, { inlineTasks: true })).join('')}
          </div>`
    }
  `;

  mainEl.querySelectorAll('[data-progress-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-progress-filter');
      state.checklistsFilter = state.checklistsFilter === target ? 'all' : target;
      render();
    });
  });

  mainEl.querySelectorAll('[data-checklists-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.checklistsFilter = btn.getAttribute('data-checklists-filter') || 'all';
      render();
    });
  });

  bindCardEvents();
}

function renderEditorScreen(note) {
  const now = new Date();
  const isChecklist = note.kind === 'checklist';
  const noteTasks = isChecklist ? getNoteTasks(note.id) : [];
  const doneSet = isChecklist ? getCompletedSet(note, now) : new Set();
  const doneCount = noteTasks.filter((t) => doneSet.has(t.id)).length;
  const totalCount = noteTasks.length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
  const hasAnySchedule = isChecklist && noteTasks.some((t) => hasExplicitTaskSchedule(t));
  const todayTasks = isChecklist
    ? noteTasks.filter((t) =>
        isTaskScheduledForDate(note.recurrence, t, now, state.preferences.weeklyResetDay)
      )
    : [];
  if (state.editorTaskFilter === 'today' && !hasAnySchedule) {
    state.editorTaskFilter = 'all';
  }

  let metaText = 'Sticky Note';
  if (isChecklist) {
    if (note.recurrence) {
      const recCap = note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1);
      const resetText = getResetCountdown(
        note.recurrence,
        state.preferences.weeklyResetDay,
        now
      );
      metaText = `${recCap} · ${doneCount}/${totalCount} done · ${resetText}`;
    } else {
      metaText = `Regular Checklist · ${doneCount}/${totalCount} done`;
    }
  }

  const visibleTasks = noteTasks.filter((t) => {
    const isDone = doneSet.has(t.id);
    if (state.editorTaskFilter === 'today') {
      return isTaskScheduledForDate(note.recurrence, t, now, state.preferences.weeklyResetDay);
    }
    if (state.editorTaskFilter === 'pending') return !isDone;
    if (state.editorTaskFilter === 'completed') return isDone;
    return true;
  });

  const colorDrawerHtml = state.showColorDrawer
    ? `
      <div class="editor-color-drawer">
        <span style="font-size: 12.5px; color: var(--text-secondary); font-weight: 500;">Color</span>
        <div class="swatch-row m-swatch-row">
          ${COLOR_OPTIONS.map(
            (c) => `
            <button
              type="button"
              class="swatch m-swatch ${note.color === c.id ? 'selected' : ''}"
              data-editor-color="${c.id}"
              data-color="${c.id}"
              aria-label="${c.label}"
            ></button>
          `
          ).join('')}
        </div>
      </div>
    `
    : '';

  const addDraftActive =
    state.addScheduleDraft.mode !== 'none' || Boolean(state.addScheduleDraft.reminderTime);

  const filterButtons = [
    { id: 'all', label: `All (${totalCount})` },
    ...(hasAnySchedule ? [{ id: 'today', label: `Today (${todayTasks.length})` }] : []),
    { id: 'pending', label: `Pending (${totalCount - doneCount})` },
    { id: 'completed', label: `Done (${doneCount})` },
  ];

  const bodyHtml = isChecklist
    ? `
      <div class="editor-body-scroll">
        <div class="m-bar-track"><div class="m-bar-fill" style="width: ${pct}%;"></div></div>

        <div class="editor-filter-row filter-strip">
          ${filterButtons
            .map(
              (f) => `
            <button
              type="button"
              class="filter-btn ${state.editorTaskFilter === f.id ? 'active' : ''}"
              data-editor-task-filter="${f.id}"
            >${f.label}</button>
          `
            )
            .join('')}
        </div>

        ${
          visibleTasks.length === 0
            ? `<div class="empty-state">${
                totalCount === 0
                  ? 'No items yet. Add your first item below.'
                  : state.editorTaskFilter === 'today'
                    ? 'No tasks scheduled for today.'
                    : 'No items in this filter.'
              }</div>`
            : `<div class="m-task-list">
                ${visibleTasks
                  .map((task) => {
                    const checked = doneSet.has(task.id);
                    const fullIndex = noteTasks.findIndex((t) => t.id === task.id);
                    const isFirst = fullIndex <= 0;
                    const isLast = fullIndex === noteTasks.length - 1;

                    if (state.editingTaskId === task.id) {
                      return `
                        <form class="m-task-edit-card" data-edit-task-form="${escapeHtml(task.id)}">
                          <input
                            class="m-input"
                            name="title"
                            type="text"
                            value="${escapeHtml(task.title)}"
                            required
                            placeholder="Task title"
                            autocomplete="off"
                          />
                          <input
                            class="m-input"
                            name="details"
                            type="text"
                            value="${escapeHtml(task.details || '')}"
                            placeholder="Optional details"
                            autocomplete="off"
                          />
                          ${renderMobileScheduleEditorHtml('edit', state.editScheduleDraft)}
                          <div class="m-task-edit-actions">
                            <button type="button" class="m-btn m-btn-secondary" data-cancel-task-edit>Cancel</button>
                            <button type="submit" class="m-btn m-btn-primary">Save</button>
                          </div>
                        </form>
                      `;
                    }

                    const schedLabel = formatTaskScheduleLabel(task);
                    const isDueToday =
                      hasExplicitTaskSchedule(task) &&
                      isTaskScheduledForDate(
                        note.recurrence,
                        task,
                        now,
                        state.preferences.weeklyResetDay
                      );
                    const timeLabel = task.reminderTime || '';
                    const badgeParts = [];
                    if (schedLabel) {
                      badgeParts.push(
                        `<span class="m-sched-badge ${isDueToday && !checked ? 'due-today' : ''}">${escapeHtml(schedLabel)}${
                          timeLabel ? ` · ${escapeHtml(timeLabel)}` : ''
                        }</span>`
                      );
                    } else if (timeLabel) {
                      badgeParts.push(
                        `<span class="m-sched-badge">Remind ${escapeHtml(timeLabel)}</span>`
                      );
                    }
                    if (isDueToday && !checked) {
                      badgeParts.push('<span class="m-today-badge">Today</span>');
                    }
                    if (task.reminderEnabled === false && (schedLabel || timeLabel)) {
                      badgeParts.push('<span class="m-muted-badge">Muted</span>');
                    }

                    return `
                      <div class="m-task-row" data-task-id="${escapeHtml(task.id)}">
                        <button
                          type="button"
                          class="m-check-hit"
                          data-toggle-task="${escapeHtml(task.id)}"
                          aria-label="${checked ? 'Uncheck item' : 'Check item'}"
                        >
                          <span class="m-check-box ${checked ? 'checked' : ''}">
                            ${
                              checked
                                ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`
                                : ''
                            }
                          </span>
                        </button>
                        <div class="m-task-content" data-edit-task="${escapeHtml(task.id)}">
                          <div class="m-task-title ${checked ? 'done' : ''}">${escapeHtml(task.title)}</div>
                          ${
                            task.details
                              ? `<div class="m-task-details">${escapeHtml(task.details)}</div>`
                              : ''
                          }
                          ${
                            badgeParts.length > 0
                              ? `<div class="m-task-badges">${badgeParts.join('')}</div>`
                              : ''
                          }
                        </div>
                        <div class="m-task-controls">
                          <button
                            type="button"
                            class="touch-icon-btn"
                            data-move-task="${escapeHtml(task.id)}"
                            data-move-dir="-1"
                            aria-label="Move item up"
                            title="Move up"
                            ${isFirst ? 'disabled' : ''}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>
                          </button>
                          <button
                            type="button"
                            class="touch-icon-btn"
                            data-move-task="${escapeHtml(task.id)}"
                            data-move-dir="1"
                            aria-label="Move item down"
                            title="Move down"
                            ${isLast ? 'disabled' : ''}
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                          </button>
                          <button
                            type="button"
                            class="touch-icon-btn"
                            data-delete-task="${escapeHtml(task.id)}"
                            aria-label="Delete item"
                            title="Delete item"
                          >
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
                          </button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </div>

      <form id="editor-add-task-form" class="m-add-task-bar">
        <div class="m-add-task-row">
          <input
            id="editor-new-task-input"
            class="m-add-task-input"
            type="text"
            placeholder="Add checklist item..."
            autocomplete="off"
          />
          <button
            id="btn-toggle-add-schedule"
            type="button"
            class="touch-icon-btn ${state.showAddSchedule || addDraftActive ? 'active' : ''}"
            aria-label="Set task schedule and reminder"
            title="Schedule & Reminder"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>
          </button>
          <button
            id="btn-toggle-add-details"
            type="button"
            class="touch-icon-btn ${state.showAddDetails ? 'active' : ''}"
            aria-label="Toggle optional item details"
            title="Optional details"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h12M4 18h8"/></svg>
          </button>
          <button type="submit" class="m-btn m-btn-primary">Add</button>
        </div>
        ${
          state.showAddDetails
            ? `<input id="editor-new-task-details" class="m-add-task-input" type="text" placeholder="Optional details or note..." autocomplete="off" />`
            : ''
        }
        ${state.showAddSchedule ? renderMobileScheduleEditorHtml('add', state.addScheduleDraft) : ''}
      </form>
    `
    : `
      <div class="editor-body-scroll">
        <textarea
          id="editor-textarea"
          class="editor-textarea"
          placeholder="Write your note here..."
          aria-label="Note content"
        >${escapeHtml(note.content || '')}</textarea>
      </div>
    `;

  mainEl.innerHTML = `
    <div class="editor-screen" data-color="${escapeHtml(note.color || 'paper')}">
      <div class="editor-top-bar">
        <input
          id="editor-title-input"
          class="editor-title-input"
          type="text"
          value="${escapeHtml(note.title || '')}"
          placeholder="Note title"
          aria-label="Note title"
          autocomplete="off"
        />
        <div class="editor-meta-row">
          <span class="editor-meta-text">${escapeHtml(metaText)}</span>
          <div class="editor-action-strip">
            <button
              id="btn-editor-color"
              type="button"
              class="touch-icon-btn ${state.showColorDrawer ? 'active' : ''}"
              aria-label="Change note color"
              title="Color"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/></svg>
            </button>
            <button
              id="btn-editor-pin"
              type="button"
              class="touch-icon-btn ${note.pinned ? 'active' : ''}"
              aria-label="${note.pinned ? 'Unpin note' : 'Pin note'}"
              title="${note.pinned ? 'Pinned' : 'Pin note'}"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
            </button>
            <button
              id="btn-editor-archive"
              type="button"
              class="touch-icon-btn"
              aria-label="Archive note"
              title="Archive"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>
            </button>
            <button
              id="btn-editor-delete"
              type="button"
              class="touch-icon-btn"
              aria-label="Delete note"
              title="Delete"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
            </button>
          </div>
        </div>
      </div>

      ${colorDrawerHtml}
      ${bodyHtml}
    </div>
  `;

  const preserveEditorInputsAndRender = (focusSelector = null) => {
    const prevAddTitle = mainEl.querySelector('#editor-new-task-input')?.value ?? '';
    const prevAddDetails = mainEl.querySelector('#editor-new-task-details')?.value ?? '';
    const prevEditTitle = mainEl.querySelector('[data-edit-task-form] input[name="title"]')?.value ?? null;
    const prevEditDetails =
      mainEl.querySelector('[data-edit-task-form] input[name="details"]')?.value ?? null;

    render();

    const addTitleEl = mainEl.querySelector('#editor-new-task-input');
    if (addTitleEl) addTitleEl.value = prevAddTitle;
    const addDetailsEl = mainEl.querySelector('#editor-new-task-details');
    if (addDetailsEl) addDetailsEl.value = prevAddDetails;
    if (prevEditTitle !== null) {
      const editTitleEl = mainEl.querySelector('[data-edit-task-form] input[name="title"]');
      if (editTitleEl) editTitleEl.value = prevEditTitle;
    }
    if (prevEditDetails !== null) {
      const editDetailsEl = mainEl.querySelector('[data-edit-task-form] input[name="details"]');
      if (editDetailsEl) editDetailsEl.value = prevEditDetails;
    }
    if (focusSelector) {
      mainEl.querySelector(focusSelector)?.focus();
    }
  };

  const getDraft = (scope) => (scope === 'edit' ? state.editScheduleDraft : state.addScheduleDraft);

  mainEl.querySelectorAll('[data-m-sched-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.getAttribute('data-m-sched-scope');
      const mode = btn.getAttribute('data-m-sched-mode');
      const draft = getDraft(scope);
      draft.mode = mode;
      if (mode === 'weekdays' && draft.days.length === 0) {
        draft.days = [new Date().getDay()];
      }
      preserveEditorInputsAndRender();
    });
  });

  mainEl.querySelectorAll('[data-m-sched-day]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.getAttribute('data-m-sched-scope');
      const day = Number(btn.getAttribute('data-m-sched-day'));
      const draft = getDraft(scope);
      if (draft.days.includes(day)) {
        draft.days = draft.days.filter((d) => d !== day);
      } else {
        draft.days = [...draft.days, day].sort((a, b) => a - b);
      }
      preserveEditorInputsAndRender();
    });
  });

  mainEl.querySelectorAll('[data-m-sched-dom]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const scope = sel.getAttribute('data-m-sched-scope');
      getDraft(scope).dayOfMonth = Number(e.target.value) || 1;
    });
  });

  mainEl.querySelectorAll('[data-m-sched-time]').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const scope = inp.getAttribute('data-m-sched-scope');
      getDraft(scope).reminderTime = e.target.value || '';
    });
  });

  mainEl.querySelectorAll('[data-m-sched-notify]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const scope = chk.getAttribute('data-m-sched-scope');
      getDraft(scope).reminderEnabled = e.target.checked;
    });
  });

  // Bind Title autosave (debounced 500ms + flush on blur)
  const titleInput = mainEl.querySelector('#editor-title-input');
  titleInput?.addEventListener('input', (e) => {
    pendingEditorNoteId = note.id;
    pendingTitleDraft = e.target.value;
    clearTimeout(titleSaveTimer);
    titleSaveTimer = setTimeout(() => {
      flushPendingEdits();
    }, 500);
  });
  titleInput?.addEventListener('blur', () => {
    if (pendingTitleDraft !== null) flushPendingEdits();
  });

  // Bind Plain Note Textarea autosave
  const textarea = mainEl.querySelector('#editor-textarea');
  textarea?.addEventListener('input', (e) => {
    pendingEditorNoteId = note.id;
    pendingContentDraft = e.target.value;
    clearTimeout(contentSaveTimer);
    contentSaveTimer = setTimeout(() => {
      flushPendingEdits();
    }, 500);
  });
  textarea?.addEventListener('blur', () => {
    if (pendingContentDraft !== null) flushPendingEdits();
  });

  // Top action strip
  mainEl.querySelector('#btn-editor-color')?.addEventListener('click', async () => {
    await flushPendingEdits();
    state.showColorDrawer = !state.showColorDrawer;
    render();
  });

  mainEl.querySelectorAll('[data-editor-color]').forEach((swatch) => {
    swatch.addEventListener('click', async () => {
      const color = swatch.getAttribute('data-editor-color');
      await flushPendingEdits();
      await api.updateNote({ id: note.id, color });
      state.showColorDrawer = false;
      await refreshData({ forceSyncEditor: true });
      await refreshHistoryStatus();
    });
  });

  mainEl.querySelector('#btn-editor-pin')?.addEventListener('click', async () => {
    await flushPendingEdits();
    await api.updateNote({ id: note.id, pinned: !note.pinned });
    await refreshData({ forceSyncEditor: true });
    await refreshHistoryStatus();
    showToast(note.pinned ? 'Unpinned note.' : 'Note pinned.');
  });

  mainEl.querySelector('#btn-editor-archive')?.addEventListener('click', async () => {
    await flushPendingEdits();
    await api.updateNote({ id: note.id, archived: true });
    state.openNoteId = null;
    await refreshData();
    await refreshHistoryStatus();
    showToast('Moved to Archive.');
  });

  mainEl.querySelector('#btn-editor-delete')?.addEventListener('click', async () => {
    await flushPendingEdits();
    await api.deleteNote(note.id);
    state.openNoteId = null;
    await refreshData();
    await refreshHistoryStatus();
    showToast('Deleted. Tap Undo to restore.');
  });

  // Checklist controls
  mainEl.querySelectorAll('[data-editor-task-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editorTaskFilter = btn.getAttribute('data-editor-task-filter') || 'all';
      render();
    });
  });

  mainEl.querySelectorAll('[data-toggle-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-toggle-task');
      const task = state.tasks.find((t) => t.id === taskId);
      const periodKey =
        getEffectiveTaskPeriodKey(
          note.recurrence,
          task,
          new Date(),
          state.preferences.weeklyResetDay
        ) || '';
      await api.toggleTaskCompletion(note.id, taskId, periodKey);
      await refreshData({ forceSyncEditor: true });
      await refreshHistoryStatus();
    });
  });

  mainEl.querySelectorAll('[data-edit-task]').forEach((el) => {
    el.addEventListener('click', () => {
      const taskId = el.getAttribute('data-edit-task');
      const task = state.tasks.find((t) => t.id === taskId);
      state.editingTaskId = taskId;
      state.editScheduleDraft = scheduleDraftFromTask(task);
      render();
      const titleField = mainEl.querySelector('[data-edit-task-form] input[name="title"]');
      titleField?.focus();
    });
  });

  mainEl.querySelector('[data-cancel-task-edit]')?.addEventListener('click', () => {
    state.editingTaskId = null;
    state.editScheduleDraft = emptyScheduleDraft();
    render();
  });

  mainEl.querySelector('[data-edit-task-form]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const taskId = form.getAttribute('data-edit-task-form');
    const titleVal = form.querySelector('input[name="title"]')?.value?.trim();
    const detailsVal = form.querySelector('input[name="details"]')?.value?.trim() || '';
    if (!titleVal) return;
    const schedulePatch = schedulePayloadFromDraft(state.editScheduleDraft);
    await api.updateTask({
      id: taskId,
      title: titleVal,
      details: detailsVal,
      ...schedulePatch,
    });
    state.editingTaskId = null;
    state.editScheduleDraft = emptyScheduleDraft();
    await refreshData({ forceSyncEditor: true });
    await refreshHistoryStatus();
  });

  mainEl.querySelectorAll('[data-move-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-move-task');
      const dir = Number(btn.getAttribute('data-move-dir'));
      const ordered = getNoteTasks(note.id).map((t) => t.id);
      const idx = ordered.indexOf(taskId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= ordered.length) return;
      [ordered[idx], ordered[targetIdx]] = [ordered[targetIdx], ordered[idx]];
      await api.reorderTasks(note.id, ordered);
      await refreshData({ forceSyncEditor: true });
      await refreshHistoryStatus();
    });
  });

  mainEl.querySelectorAll('[data-delete-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-delete-task');
      await api.deleteTask(taskId);
      await refreshData({ forceSyncEditor: true });
      await refreshHistoryStatus();
      showToast('Item deleted.');
    });
  });

  mainEl.querySelector('#btn-toggle-add-details')?.addEventListener('click', () => {
    state.showAddDetails = !state.showAddDetails;
    preserveEditorInputsAndRender(state.showAddDetails ? '#editor-new-task-details' : '#editor-new-task-input');
  });

  mainEl.querySelector('#btn-toggle-add-schedule')?.addEventListener('click', () => {
    state.showAddSchedule = !state.showAddSchedule;
    preserveEditorInputsAndRender();
  });

  mainEl.querySelector('#editor-add-task-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const titleField = mainEl.querySelector('#editor-new-task-input');
    const detailsField = mainEl.querySelector('#editor-new-task-details');
    const titleVal = titleField ? titleField.value.trim() : '';
    const detailsVal = detailsField ? detailsField.value.trim() : '';
    if (!titleVal) return;
    await api.createTask({
      noteId: note.id,
      title: titleVal,
      details: detailsVal,
      ...schedulePayloadFromDraft(state.addScheduleDraft),
    });
    state.showAddDetails = false;
    state.showAddSchedule = false;
    state.addScheduleDraft = emptyScheduleDraft();
    await refreshData({ forceSyncEditor: true });
    await refreshHistoryStatus();
    const nextField = mainEl.querySelector('#editor-new-task-input');
    nextField?.focus();
  });
}

function renderHistoryTab() {
  const rec = state.historyRecurrence;
  const count = rec === 'daily' ? 10 : 6;
  const periods = getRecentPeriods(rec, count, state.preferences.weeklyResetDay, new Date());
  const checklists = state.notes.filter((n) => n.kind === 'checklist' && n.recurrence === rec);
  const activeTaskIds = new Set(
    state.tasks
      .filter((t) => checklists.some((c) => !c.archived && c.id === t.noteId))
      .map((t) => t.id)
  );

  mainEl.innerHTML = `
    <div class="segmented three">
      ${['daily', 'weekly', 'monthly']
        .map(
          (r) => `
        <button type="button" class="seg-opt ${rec === r ? 'active' : ''}" data-hist-rec="${r}">
          ${r.charAt(0).toUpperCase() + r.slice(1)}
        </button>
      `
        )
        .join('')}
    </div>
    <div style="font-size: 12px; color: var(--text-muted); padding: 0 2px;">
      Recurring checklist history stored in local SQLite. Regular checklists are excluded.
    </div>
    ${periods
      .map((p) => {
        const recs = state.completions.filter(
          (c) => c.recurrence === rec && c.periodKey === p.periodKey
        );
        const done = recs.length;
        const denom = Math.max(activeTaskIds.size, done);
        const pct = denom > 0 ? Math.round((done / denom) * 100) : 0;

        return `
          <article class="m-period-card">
            <div class="m-period-head">
              <strong style="font-size: 14px;">${escapeHtml(p.label)}</strong>
              <span class="tabular" style="font-size: 12.5px; color: var(--text-secondary);">${done}/${denom} (${pct}%)</span>
            </div>
            <div class="m-bar-track"><div class="m-bar-fill" style="width: ${pct}%;"></div></div>
            <ul class="m-period-list">
              ${
                recs.length === 0
                  ? `<li class="m-period-item"><span>No tasks completed in this period</span></li>`
                  : recs
                      .map(
                        (r) => `
                      <li class="m-period-item">
                        <span>✓ ${escapeHtml(r.taskTitleSnapshot)}</span>
                        <span style="font-size: 11.5px; color: var(--text-muted);">Done</span>
                      </li>
                    `
                      )
                      .join('')
              }
            </ul>
          </article>
        `;
      })
      .join('')}
  `;

  mainEl.querySelectorAll('[data-hist-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.historyRecurrence = btn.getAttribute('data-hist-rec') || 'daily';
      render();
    });
  });
}

function renderSettingsTab() {
  const p = state.preferences;
  const info = state.systemInfo || {
    displayServer: 'Android WebView',
    desktopEnv: 'Android',
    dbPath: 'Android private app storage (notes.db)',
  };
  const sync = state.syncStatus || {
    protocolImplemented: true,
    state: 'disconnected',
    stateLabel: 'Disconnected',
    connectionStatus: 'Not paired',
    deviceId: 'Initializing...',
    deviceName: 'Android Device',
    platform: 'android',
    role: 'client',
    pairedPeerName: null,
    initialSyncCompleted: false,
    autoSyncEnabled: true,
    lastSyncAt: null,
    trackedEntities: 0,
    tombstoneCount: 0,
    latestChangeSeq: 0,
    pendingChanges: 0,
    conflictCount: 0,
    progressMessage: null,
    lastError: null,
  };
  const archivedNotes = state.notes.filter((n) => n.archived);
  const activePeers = (state.syncPeers || []).filter((peer) => !peer.revokedAt);
  const pendingInitialPeer = activePeers.find((peer) => !peer.initialSyncCompleted);
  const readyPeer = activePeers.find((peer) => peer.initialSyncCompleted);
  const tone = syncStatusTone(sync.state);

  mainEl.innerHTML = `
    <div class="m-section-title">Appearance & Checklists</div>
    <section class="m-group">
      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Theme</div>
          <div class="m-setting-hint">Light or dark mobile surface palette</div>
        </div>
        <select id="m-pref-theme" class="m-select">
          <option value="light" ${p.theme === 'light' ? 'selected' : ''}>Light</option>
          <option value="dark" ${p.theme === 'dark' ? 'selected' : ''}>Dark</option>
        </select>
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Weekly Reset Day</div>
          <div class="m-setting-hint">Day when weekly checklists begin a new period</div>
        </div>
        <select id="m-pref-reset-day" class="m-select">
          ${WEEKDAY_NAMES.map(
            (name, idx) =>
              `<option value="${idx}" ${Number(p.weeklyResetDay) === idx ? 'selected' : ''}>${name}</option>`
          ).join('')}
        </select>
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Automatic Task Notifications</div>
          <div class="m-setting-hint">Notify on Android when daily, weekday, or monthly tasks are due</div>
        </div>
        <input id="m-pref-notif" class="m-switch" type="checkbox" ${p.enableNotifications ? 'checked' : ''} />
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Scheduled Task Reminders</div>
          <div class="m-setting-hint">Alert for weekday-specific (e.g., Mon/Tue) and monthly scheduled tasks</div>
        </div>
        <input id="m-pref-notify-scheduled" class="m-switch" type="checkbox" ${p.notifyScheduledTasks !== false ? 'checked' : ''} />
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Default Reminder Time</div>
          <div class="m-setting-hint">Used when a scheduled task has no custom time</div>
        </div>
        <input id="m-pref-default-time" class="m-select" type="time" value="${escapeHtml(p.defaultReminderTime || '09:00')}" />
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Check Due Reminders Now</div>
          <div class="m-setting-hint">Trigger notifications for any pending tasks scheduled today</div>
        </div>
        <button id="m-btn-check-notif" type="button" class="m-btn m-btn-secondary">Check</button>
      </div>
    </section>

    <div class="m-section-title" id="sync-settings-section">Synchronization (Linux ↔ Android LAN)</div>
    <section class="m-group">
      <div class="m-setting-row stacked">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
          <span class="m-setting-label">Status</span>
          <span class="sync-status-pill ${tone}">${escapeHtml(sync.stateLabel || 'Disconnected')}</span>
        </div>
        ${sync.progressMessage ? `<div class="sync-alert info">${escapeHtml(sync.progressMessage)}</div>` : ''}
        ${sync.lastError ? `<div class="sync-alert error">${escapeHtml(sync.lastError)}</div>` : ''}
        <div class="m-sync-kv">
          <div class="m-sync-kv-line">
            <span>Connected Computer</span>
            <strong>${escapeHtml(sync.pairedPeerName || 'Not paired')}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Last Sync</span>
            <strong>${escapeHtml(formatSyncTimestamp(sync.lastSyncAt))}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Pending Local Changes</span>
            <strong class="tabular">${sync.pendingChanges || 0}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Device ID</span>
            <strong class="tabular" style="font-size: 11.5px;">${escapeHtml(sync.deviceId)}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>SQLite Change Log</span>
            <strong class="tabular">${sync.trackedEntities} tracked · ${sync.tombstoneCount} tombstones · seq #${sync.latestChangeSeq}</strong>
          </div>
        </div>
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Automatic LAN Sync</div>
          <div class="m-setting-hint">Sync changes automatically when on the same local Wi-Fi</div>
        </div>
        <input id="m-pref-auto-sync" class="m-switch" type="checkbox" ${sync.autoSyncEnabled !== false ? 'checked' : ''} />
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Background Sync &amp; Reminders</div>
          <div class="m-setting-hint">Runs via Android WorkManager every 15 min (and after reboot) even when the app is closed. Set Android Battery to Unrestricted for best reliability.</div>
        </div>
        <input id="m-pref-bg-sync" class="m-switch" type="checkbox" ${p.backgroundSyncEnabled !== false ? 'checked' : ''} />
      </div>

      <div class="m-setting-row stacked">
        <div class="m-setting-text">
          <div class="m-setting-label">Device Name</div>
          <div class="m-setting-hint">Displayed on your Linux computer during pairing</div>
        </div>
        <form id="m-device-name-form" class="m-device-row">
          <input
            id="m-device-name-input"
            class="m-input"
            type="text"
            value="${escapeHtml(sync.deviceName || 'Android Device')}"
            placeholder="Android Device"
            autocomplete="off"
          />
          <button type="submit" class="m-btn m-btn-secondary">Save</button>
        </form>
      </div>

      <div class="m-setting-row stacked">
        <div class="m-btn-row">
          <button id="m-btn-pair-device" type="button" class="m-btn m-btn-secondary" style="flex: 1;">
            Pair Computer
          </button>
          ${
            pendingInitialPeer
              ? `<button id="m-btn-start-initial-sync" type="button" class="m-btn m-btn-primary" style="flex: 1;" data-open-initial-wizard="${escapeHtml(pendingInitialPeer.peerDeviceId)}" data-peer-name="${escapeHtml(pendingInitialPeer.peerName)}">Initial Sync Setup</button>`
              : `<button id="m-btn-sync-now" type="button" class="m-btn m-btn-primary" style="flex: 1;" ${readyPeer ? '' : 'disabled'}>Sync Now</button>`
          }
        </div>
        <div class="m-setting-hint">
          ${
            pendingInitialPeer
              ? `Paired with ${escapeHtml(pendingInitialPeer.peerName)}. Tap Initial Sync Setup to choose Use Computer Data, Use Phone Data, or Merge Both.`
              : readyPeer
                ? `Bidirectional LAN sync active with ${escapeHtml(readyPeer.peerName)}. Works completely offline on your local Wi-Fi.`
                : 'Connect to your Linux desktop on the same Wi-Fi/LAN with QR or a 6-digit pairing code.'
          }
        </div>
      </div>

      ${
        state.syncConflicts.length > 0
          ? `<div class="m-setting-row stacked">${renderPersistedConflictsHtml(state.syncConflicts, { isMobile: true })}</div>`
          : ''
      }

      <div class="m-setting-row stacked">
        <div class="m-setting-label">Paired Devices (${activePeers.length})</div>
        ${renderPeersListHtml(state.syncPeers, { isMobile: true })}
      </div>

      <div class="m-setting-row stacked">
        <div class="m-setting-label">Synchronization History</div>
        ${renderSyncHistoryHtml(state.syncHistory)}
      </div>

      <div class="m-setting-row stacked">
        <div class="m-setting-label">Recoverable Pre-Sync Backups</div>
        ${renderSyncBackupsHtml(state.syncBackups, { isMobile: true })}
      </div>
    </section>

    <div class="m-section-title">Archive (${archivedNotes.length})</div>
    <section class="m-group">
      ${
        archivedNotes.length === 0
          ? `<div class="m-setting-row"><div class="m-setting-hint" style="margin: 0;">Archive is empty. Archived notes retain their completion history and can be restored anytime.</div></div>`
          : archivedNotes
              .map(
                (n) => `
              <div class="m-setting-row">
                <div class="m-setting-text">
                  <div class="m-setting-label">${escapeHtml(n.title)}</div>
                  <div class="m-setting-hint">${escapeHtml(formatRecurrenceLabel(n))}</div>
                </div>
                <div style="display: flex; gap: 6px; flex-shrink: 0;">
                  <button type="button" class="m-btn m-btn-secondary" style="min-height: 38px; padding: 0 12px; font-size: 13px;" data-restore-note="${escapeHtml(n.id)}">Restore</button>
                  <button type="button" class="m-btn m-btn-danger" style="min-height: 38px; padding: 0 12px; font-size: 13px;" data-delete-archived="${escapeHtml(n.id)}">Delete</button>
                </div>
              </div>
            `
              )
              .join('')
      }
    </section>

    <div class="m-section-title">Local SQLite Storage & Backup</div>
    <section class="m-group">
      <div class="m-setting-row stacked">
        <div class="m-setting-text">
          <div class="m-setting-label">Database Path</div>
          <div class="m-setting-hint tabular" style="word-break: break-all;">${escapeHtml(info.dbPath)}</div>
        </div>
        <div class="m-btn-row">
          <button id="m-btn-export" type="button" class="m-btn m-btn-secondary" style="flex: 1;">Export JSON</button>
          <button id="m-btn-import" type="button" class="m-btn m-btn-secondary" style="flex: 1;">Import JSON</button>
        </div>
      </div>
    </section>
  `;

  const savePref = async (patch, msg = 'Preference saved.') => {
    state.preferences = { ...state.preferences, ...patch };
    applyTheme();
    try {
      await api.updatePreferences(state.preferences);
      render();
      showToast(msg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save preference.');
    }
  };

  mainEl.querySelector('#m-pref-theme')?.addEventListener('change', (e) =>
    savePref({ theme: e.target.value })
  );
  mainEl.querySelector('#m-pref-reset-day')?.addEventListener('change', (e) =>
    savePref({ weeklyResetDay: Number(e.target.value) })
  );
  mainEl.querySelector('#m-pref-notif')?.addEventListener('change', (e) =>
    savePref({ enableNotifications: e.target.checked })
  );
  mainEl.querySelector('#m-pref-notify-scheduled')?.addEventListener('change', (e) =>
    savePref({ notifyScheduledTasks: e.target.checked })
  );
  mainEl.querySelector('#m-pref-default-time')?.addEventListener('change', (e) =>
    savePref({ defaultReminderTime: e.target.value || '09:00' }, 'Default reminder time saved.')
  );
  mainEl.querySelector('#m-pref-bg-sync')?.addEventListener('change', (e) =>
    savePref(
      { backgroundSyncEnabled: e.target.checked },
      e.target.checked ? 'Background sync enabled.' : 'Background sync paused.'
    )
  );

  mainEl.querySelector('#m-btn-check-notif')?.addEventListener('click', async () => {
    const due = await api.checkAndSendReminders(true);
    const count = Array.isArray(due) ? due.length : 0;
    showToast(
      count > 0
        ? `Sent reminder for ${count} due task${count === 1 ? '' : 's'}.`
        : 'All tasks scheduled for today are completed.'
    );
  });

  mainEl.querySelector('#m-device-name-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = mainEl.querySelector('#m-device-name-input');
    const name = input ? input.value.trim() : '';
    if (!name) return;
    try {
      state.syncStatus = await api.updateDeviceName(name);
      syncHeaderSyncIndicator();
      render();
      showToast('Device name saved.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update device name.');
    }
  });

  mainEl.querySelector('#m-pref-auto-sync')?.addEventListener('change', async (e) => {
    try {
      state.syncStatus = await api.setAutoSyncEnabled(e.target.checked);
      syncHeaderSyncIndicator();
      showToast(e.target.checked ? 'Automatic LAN sync enabled.' : 'Automatic LAN sync paused.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update auto-sync.');
    }
  });

  mainEl.querySelector('#m-btn-pair-device')?.addEventListener('click', () => {
    openMobilePairSheet();
  });

  mainEl.querySelector('#m-btn-sync-now')?.addEventListener('click', async () => {
    try {
      const res = await api.triggerSyncNow();
      await refreshData();
      await refreshMeta();
      render();
      const summary = `+${res.pulledAdded} / ~${res.pulledUpdated} / -${res.pulledDeleted} pulled, ${res.pushedCount} pushed`;
      showToast(
        res.conflictsDetected > 0
          ? `Synced with ${res.conflictsDetected} conflict(s) to resolve.`
          : `Synced (${summary}).`
      );
    } catch (err) {
      await refreshMeta();
      render();
      showToast(err instanceof Error ? err.message : 'Synchronization failed.');
    }
  });

  mainEl.querySelectorAll('[data-open-initial-wizard]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const peerId = btn.getAttribute('data-open-initial-wizard');
      const peerName = btn.getAttribute('data-peer-name') || 'Linux Desktop';
      if (peerId) openInitialSyncWizard(peerId, peerName);
    });
  });

  mainEl.querySelectorAll('[data-revoke-peer]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.getAttribute('data-revoke-peer');
      if (!peerId) return;
      try {
        await api.revokeSyncPeer(peerId);
        await refreshMeta();
        render();
        showToast('Device pairing revoked.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to revoke pairing.');
      }
    });
  });

  mainEl.querySelectorAll('[data-resolve-conflict]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const conflictId = btn.getAttribute('data-resolve-conflict');
      const choice = btn.getAttribute('data-resolve-choice');
      if (!conflictId || !choice) return;
      try {
        await api.resolveSyncConflict(conflictId, choice, null);
        await refreshData();
        await refreshMeta();
        render();
        showToast('Conflict resolved.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to resolve conflict.');
      }
    });
  });

  mainEl.querySelectorAll('[data-restore-backup]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const backupId = btn.getAttribute('data-restore-backup');
      if (!backupId) return;
      try {
        await api.restoreSyncBackup(backupId);
        state.openNoteId = null;
        await refreshData();
        await refreshHistoryStatus();
        await refreshMeta();
        render();
        showToast('Pre-sync backup restored.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Backup restore failed.');
      }
    });
  });

  mainEl.querySelectorAll('[data-restore-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-restore-note');
      await api.updateNote({ id, archived: false });
      await refreshData();
      await refreshHistoryStatus();
      showToast('Note restored.');
    });
  });

  mainEl.querySelectorAll('[data-delete-archived]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-archived');
      await api.deleteNote(id);
      await refreshData();
      await refreshHistoryStatus();
      showToast('Deleted permanently. Tap Undo to recover.');
    });
  });

  mainEl.querySelector('#m-btn-export')?.addEventListener('click', async () => {
    try {
      const backup = await api.exportBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'smart-sticky-notes-backup.json';
      a.click();
      URL.revokeObjectURL(url);
      showToast('Backup exported.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export failed.');
    }
  });

  mainEl.querySelector('#m-btn-import')?.addEventListener('click', () => {
    importInput?.click();
  });
}

let lastRenderedTab = null;

function render({ forceSyncEditor = false } = {}) {
  const prevTab = lastRenderedTab;
  const preserveScroll = !state.openNoteId && prevTab === state.activeTab && mainEl;
  const savedScrollTop = preserveScroll ? mainEl.scrollTop : 0;

  syncChrome();
  if (state.openNoteId) {
    lastRenderedTab = '__editor__';
    const note = state.notes.find((n) => n.id === state.openNoteId);
    if (note) {
      renderEditorScreen(note);
      if (forceSyncEditor) {
        const t = mainEl.querySelector('#editor-title-input');
        const c = mainEl.querySelector('#editor-textarea');
        if (t && t.value !== (note.title || '')) t.value = note.title || '';
        if (c && c.value !== (note.content || '')) c.value = note.content || '';
      }
      return;
    }
    state.openNoteId = null;
    syncChrome();
  }

  lastRenderedTab = state.activeTab;

  if (state.activeTab === 'notes') renderNotesTab();
  else if (state.activeTab === 'checklists') renderChecklistsTab();
  else if (state.activeTab === 'history') renderHistoryTab();
  else renderSettingsTab();

  if (mainEl) {
    mainEl.scrollTop = preserveScroll ? savedScrollTop : 0;
  }
}

// ============================================================================
// Create Bottom Sheet
// ============================================================================
function syncCreateSheetUi() {
  const isChecklist = state.sheetKind === 'checklist';
  const meta = RECURRENCE_META[state.sheetRecurrence] || RECURRENCE_META.daily;

  const sheetTitle = document.getElementById('sheet-title');
  const titleInput = document.getElementById('m-input-title');
  const recHint = document.getElementById('m-recurrence-hint');
  const recField = document.getElementById('m-recurrence-field');
  const tasksField = document.getElementById('m-tasks-field');
  const contentField = document.getElementById('m-content-field');

  if (sheetTitle) sheetTitle.textContent = isChecklist ? meta.title : 'New Sticky Note';
  if (titleInput) titleInput.placeholder = isChecklist ? meta.placeholder : 'e.g., Scratchpad';
  if (recHint) recHint.textContent = meta.hint;
  recField?.classList.toggle('hidden', !isChecklist);
  tasksField?.classList.toggle('hidden', !isChecklist);
  contentField?.classList.toggle('hidden', isChecklist);

  document.querySelectorAll('#m-kind-switch .seg-opt').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-kind') === state.sheetKind);
  });
  document.querySelectorAll('#m-recurrence-switch .seg-opt').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-rec') === state.sheetRecurrence);
  });
  document.querySelectorAll('#m-swatches .m-swatch').forEach((s) => {
    s.classList.toggle('selected', s.getAttribute('data-color') === state.sheetColor);
  });
}

function openCreateSheet(kind) {
  backController.notifyLeftHome();
  state.sheetKind = kind;
  state.sheetRecurrence =
    state.activeTab === 'checklists' && state.checklistsFilter === 'regular'
      ? 'none'
      : state.activeTab === 'checklists' &&
          ['daily', 'weekly', 'monthly'].includes(state.checklistsFilter)
        ? state.checklistsFilter
        : 'daily';
  state.sheetColor = kind === 'checklist' ? 'butter' : 'paper';

  const titleInput = document.getElementById('m-input-title');
  const tasksInput = document.getElementById('m-input-tasks');
  const contentInput = document.getElementById('m-input-content');
  if (titleInput) titleInput.value = '';
  if (tasksInput) tasksInput.value = '';
  if (contentInput) contentInput.value = '';

  syncCreateSheetUi();
  createSheet?.classList.remove('hidden');
  setTimeout(() => titleInput?.focus(), 60);
}

function closeCreateSheet() {
  createSheet?.classList.add('hidden');
}

// ============================================================================
// Keyboard-Aware Android Viewport Handling
// ============================================================================
function setupViewportKeyboardHandling() {
  let baselineHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  let lastWidth = window.innerWidth;

  const isEditableFocused = () => {
    const active = document.activeElement;
    return Boolean(
      active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
    );
  };

  const updateViewport = () => {
    const vv = window.visualViewport;
    const currentWidth = window.innerWidth;
    const currentHeight = vv ? vv.height : window.innerHeight;

    // Reset baseline immediately on orientation change or split-screen width change
    if (Math.abs(currentWidth - lastWidth) > 20) {
      lastWidth = currentWidth;
      baselineHeight = Math.max(currentHeight, window.innerHeight);
    } else if (!isEditableFocused() && currentHeight > baselineHeight) {
      baselineHeight = currentHeight;
    }

    document.documentElement.style.setProperty('--vvh', `${Math.round(currentHeight)}px`);

    const heightDelta = Math.max(baselineHeight, window.innerHeight) - currentHeight;
    const keyboardOpen = isEditableFocused() && heightDelta > 120;
    document.body.classList.toggle('keyboard-open', keyboardOpen);
  };

  const handleOrientationChange = () => {
    setTimeout(() => {
      lastWidth = window.innerWidth;
      baselineHeight = window.visualViewport
        ? Math.max(window.visualViewport.height, window.innerHeight)
        : window.innerHeight;
      updateViewport();
    }, 180);
  };

  window.addEventListener('orientationchange', handleOrientationChange);
  window.addEventListener('resize', updateViewport);

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateViewport);
    updateViewport();
  } else {
    updateViewport();
  }

  // Keep focused form controls visible above the Android virtual keyboard
  document.addEventListener('focusin', (e) => {
    const target = e.target;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
      target.id !== 'editor-textarea'
    ) {
      setTimeout(() => {
        updateViewport();
        try {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch {
          // Ignore unsupported smooth scroll
        }
      }, 200);
    }
  });

  document.addEventListener('focusout', () => {
    setTimeout(updateViewport, 120);
  });
}

// ============================================================================
// Static Listeners & Initialization
// ============================================================================
backBtn?.addEventListener('click', closeEditor);
undoBtn?.addEventListener('click', performUndo);
redoBtn?.addEventListener('click', performRedo);

syncTriggerBtn?.addEventListener('click', async () => {
  const openNote = state.openNoteId
    ? state.notes.find((n) => n.id === state.openNoteId) || null
    : null;
  const fromTab =
    openNote?.kind === 'checklist'
      ? 'checklists'
      : openNote?.kind === 'text'
        ? 'notes'
        : state.activeTab;
  await flushPendingEdits({ commitDraftNewTask: true });
  state.openNoteId = null;
  state.editingTaskId = null;
  state.showColorDrawer = false;
  state.showAddDetails = false;
  backController.recordTabNavigation('settings', { fromTab });
  await refreshMeta();
  render();
  setTimeout(() => {
    document.getElementById('sync-settings-section')?.scrollIntoView({ behavior: 'smooth' });
  }, 50);
});

document.getElementById('btn-fab-note')?.addEventListener('click', () => openCreateSheet('text'));
document
  .getElementById('btn-fab-checklist')
  ?.addEventListener('click', () => openCreateSheet('checklist'));

document.querySelectorAll('#mobile-nav .nav-tab').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const targetTab = btn.getAttribute('data-tab');
    if (!targetTab) return;
    await flushPendingEdits({ commitDraftNewTask: true });
    state.openNoteId = null;
    state.editingTaskId = null;
    state.showColorDrawer = false;
    state.showAddDetails = false;
    backController.recordTabNavigation(targetTab);
    if (targetTab === 'settings') {
      await refreshMeta();
    }
    render();
  });
});

document.getElementById('sheet-close')?.addEventListener('click', closeCreateSheet);
document.getElementById('sheet-cancel')?.addEventListener('click', closeCreateSheet);
createSheet?.addEventListener('click', (e) => {
  if (e.target === createSheet) closeCreateSheet();
});

// ============================================================================
// Mobile LAN Pairing Sheet (mDNS Discovery + Manual IP/Port + QR Paste + Poll)
// ============================================================================
const pairState = {
  step: 'input', // input | waiting
  scanning: false,
  discovered: [],
  host: '',
  port: '45821',
  code: '',
  sessionId: null,
  serverName: '',
  error: null,
  pollTimer: null,
};

function stopPairPolling() {
  if (pairState.pollTimer) {
    clearInterval(pairState.pollTimer);
    pairState.pollTimer = null;
  }
}

function closeMobilePairSheet() {
  stopPairPolling();
  pairSheet?.classList.add('hidden');
}

function renderMobilePairSheet() {
  if (!pairBody) return;

  if (pairState.step === 'waiting') {
    pairBody.innerHTML = `
      <div class="sync-wizard-loading">
        <div class="sync-wizard-step-title">Waiting for authorization</div>
        <div class="sync-muted-note">
          Click <strong>Authorize Device</strong> on <strong>${escapeHtml(pairState.serverName || pairState.host)}</strong> to complete secure pairing.
        </div>
      </div>
      ${pairState.error ? `<div class="sync-alert error">${escapeHtml(pairState.error)}</div>` : ''}
      <div class="sheet-actions">
        <button id="m-pair-back-btn" type="button" class="m-btn m-btn-secondary">Cancel</button>
      </div>
    `;
    pairBody.querySelector('#m-pair-back-btn')?.addEventListener('click', () => {
      stopPairPolling();
      pairState.step = 'input';
      renderMobilePairSheet();
    });
    return;
  }

  pairBody.innerHTML = `
    <div class="sync-muted-note">
      Open <strong>Settings → Synchronization → Pair New Device</strong> on your Linux computer, then scan the local network or enter the IP address and 6-digit code.
    </div>

    ${pairState.error ? `<div class="sync-alert error">${escapeHtml(pairState.error)}</div>` : ''}

    <div class="field">
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <label>Discovered Computers (LAN / mDNS)</label>
        <button id="m-btn-scan-lan" type="button" class="m-btn m-btn-secondary" style="min-height: 34px; padding: 0 11px; font-size: 12.5px;" ${pairState.scanning ? 'disabled' : ''}>
          ${pairState.scanning ? 'Scanning...' : 'Scan LAN'}
        </button>
      </div>
      ${
        pairState.discovered.length > 0
          ? `<div class="sync-discovered-list">
              ${pairState.discovered
                .map(
                  (d) => `
                <button type="button" class="sync-discovered-item ${pairState.host === d.host ? 'selected' : ''}" data-pick-peer-host="${escapeHtml(d.host)}" data-pick-peer-port="${d.port}">
                  <div>
                    <div style="font-size: 13.5px; font-weight: 600;">${escapeHtml(d.deviceName)}</div>
                    <div class="sync-item-meta tabular">${escapeHtml(d.host)}:${d.port}</div>
                  </div>
                  <span style="font-size: 12px; color: var(--accent); font-weight: 600;">Select</span>
                </button>
              `
                )
                .join('')}
            </div>`
          : `<div class="sync-muted-note">${pairState.scanning ? 'Searching local Wi-Fi...' : 'No computers auto-discovered yet. Tap Scan LAN or enter the IP address manually below.'}</div>`
      }
    </div>

    <div class="field">
      <label for="m-pair-qr-paste">Paste QR Payload (optional)</label>
      <input id="m-pair-qr-paste" class="m-input" type="text" placeholder="Paste JSON or smartstickynotes://pair?..." autocomplete="off" />
    </div>

    <form id="m-pair-form" class="sheet-form">
      <div style="display: grid; grid-template-columns: 2fr 1fr; gap: 8px;">
        <div class="field">
          <label for="m-pair-host">Computer LAN IP</label>
          <input id="m-pair-host" class="m-input" type="text" required value="${escapeHtml(pairState.host)}" placeholder="192.168.1.50" autocomplete="off" />
        </div>
        <div class="field">
          <label for="m-pair-port">Port</label>
          <input id="m-pair-port" class="m-input" type="number" required value="${escapeHtml(pairState.port)}" placeholder="45821" />
        </div>
      </div>

      <div class="field">
        <label for="m-pair-code">6-Digit Temporary Pairing Code</label>
        <input id="m-pair-code" class="m-input" type="text" inputmode="numeric" maxlength="6" required value="${escapeHtml(pairState.code)}" placeholder="123456" autocomplete="off" />
      </div>

      <div class="sheet-actions">
        <button id="m-pair-cancel" type="button" class="m-btn m-btn-secondary">Cancel</button>
        <button type="submit" class="m-btn m-btn-primary">Request Pairing</button>
      </div>
    </form>
  `;

  pairBody.querySelector('#m-btn-scan-lan')?.addEventListener('click', async () => {
    pairState.scanning = true;
    pairState.error = null;
    renderMobilePairSheet();
    try {
      const peers = await api.discoverLanPeers();
      pairState.discovered = Array.isArray(peers) ? peers : [];
      if (pairState.discovered.length === 1 && !pairState.host) {
        pairState.host = pairState.discovered[0].host;
        pairState.port = String(pairState.discovered[0].port || 45821);
      }
    } catch {
      pairState.discovered = [];
    } finally {
      pairState.scanning = false;
      renderMobilePairSheet();
    }
  });

  pairBody.querySelectorAll('[data-pick-peer-host]').forEach((btn) => {
    btn.addEventListener('click', () => {
      pairState.host = btn.getAttribute('data-pick-peer-host') || '';
      pairState.port = btn.getAttribute('data-pick-peer-port') || '45821';
      renderMobilePairSheet();
    });
  });

  pairBody.querySelector('#m-pair-qr-paste')?.addEventListener('input', (e) => {
    const parsed = parsePairingQrPayload(e.target.value);
    if (parsed) {
      pairState.host = parsed.host;
      pairState.port = String(parsed.port || 45821);
      pairState.code = parsed.code;
      pairState.sessionId = parsed.sessionId;
      pairState.error = null;
      renderMobilePairSheet();
      showToast('QR pairing details filled.');
    }
  });

  pairBody.querySelector('#m-pair-cancel')?.addEventListener('click', closeMobilePairSheet);

  pairBody.querySelector('#m-pair-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const hostVal = pairBody.querySelector('#m-pair-host')?.value?.trim() || '';
    const portVal = Number(pairBody.querySelector('#m-pair-port')?.value || 45821);
    const codeVal = pairBody.querySelector('#m-pair-code')?.value?.trim() || '';
    pairState.host = hostVal;
    pairState.port = String(portVal);
    pairState.code = codeVal;
    pairState.error = null;

    try {
      const ack = await api.requestDevicePairing(hostVal, portVal, codeVal, pairState.sessionId);
      pairState.serverName = ack.serverDeviceName || hostVal;
      pairState.step = 'waiting';
      renderMobilePairSheet();
      startPairPolling();
    } catch (err) {
      pairState.error = err instanceof Error ? err.message : String(err);
      renderMobilePairSheet();
    }
  });
}

function startPairPolling() {
  stopPairPolling();
  pairState.pollTimer = setInterval(async () => {
    try {
      const res = await api.pollPairingStatus();
      if (res.status === 'approved') {
        stopPairPolling();
        closeMobilePairSheet();
        await refreshMeta();
        render();
        showToast(`Paired with ${res.peerName || 'Computer'}!`);
        if (res.peerDeviceId) {
          openInitialSyncWizard(res.peerDeviceId, res.peerName || 'Computer');
        }
      } else if (res.status === 'rejected' || res.status === 'expired') {
        stopPairPolling();
        pairState.step = 'input';
        pairState.error =
          res.status === 'rejected'
            ? 'Pairing request was rejected on the computer.'
            : 'Pairing session expired. Generate a new code on the computer.';
        renderMobilePairSheet();
        await refreshMeta();
      }
    } catch (err) {
      stopPairPolling();
      pairState.step = 'input';
      pairState.error = err instanceof Error ? err.message : 'Lost connection while waiting for approval.';
      renderMobilePairSheet();
    }
  }, 1200);
}

async function openMobilePairSheet() {
  backController.notifyLeftHome();
  pairState.step = 'input';
  pairState.error = null;
  pairState.code = '';
  pairState.sessionId = null;
  pairSheet?.classList.remove('hidden');
  renderMobilePairSheet();
  // Auto-trigger a quick non-blocking mDNS scan on open
  pairState.scanning = true;
  renderMobilePairSheet();
  try {
    const peers = await api.discoverLanPeers();
    pairState.discovered = Array.isArray(peers) ? peers : [];
    if (pairState.discovered.length === 1 && !pairState.host) {
      pairState.host = pairState.discovered[0].host;
      pairState.port = String(pairState.discovered[0].port || 45821);
    }
  } catch {
    pairState.discovered = [];
  } finally {
    pairState.scanning = false;
    if (!pairSheet?.classList.contains('hidden') && pairState.step === 'input') {
      renderMobilePairSheet();
    }
  }
}

// ============================================================================
// Mobile Initial Synchronization Wizard (Option A / B / C -> Preview -> Confirm)
// ============================================================================
const wizardState = {
  peerDeviceId: null,
  peerName: 'Computer',
  step: 'choose', // choose | preview
  strategy: 'merge_both',
  preview: null,
  resolutions: {}, // conflictId -> { choice, manual }
  loading: false,
  loadingMessage: '',
  error: null,
};

function renderMobileWizardSheet() {
  if (!wizardBody) return;
  wizardBody.innerHTML = renderInitialWizardHtml(wizardState, { isMobile: true });

  // Strategy radio selection
  wizardBody.querySelectorAll('input[name="initial-sync-strategy"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      wizardState.strategy = e.target.value;
      wizardState.error = null;
      renderMobileWizardSheet();
    });
  });

  // Conflict resolution choice buttons
  wizardBody.querySelectorAll('[data-conflict-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.getAttribute('data-conflict-target');
      const choice = btn.getAttribute('data-conflict-choice');
      if (!cid || !choice) return;
      const existing = wizardState.resolutions[cid] || {};
      wizardState.resolutions[cid] = {
        choice,
        manual: existing.manual || null,
      };
      renderMobileWizardSheet();
    });
  });

  // Manual merge field inputs
  wizardBody.querySelectorAll('[data-manual-field]').forEach((input) => {
    const handler = (e) => {
      const cid = input.getAttribute('data-conflict-target');
      const field = input.getAttribute('data-manual-field');
      if (!cid || !field) return;
      const entry = wizardState.resolutions[cid] || { choice: 'manual_merge', manual: {} };
      entry.manual = entry.manual || {};
      entry.manual[field] = input.type === 'checkbox' ? e.target.checked : e.target.value;
      wizardState.resolutions[cid] = entry;
    };
    input.addEventListener('input', handler);
    input.addEventListener('change', handler);
  });

  // Wizard actions
  wizardBody.querySelectorAll('[data-wizard-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.getAttribute('data-wizard-action');
      if (action === 'cancel') {
        await closeInitialSyncWizard(true);
      } else if (action === 'back') {
        wizardState.step = 'choose';
        wizardState.preview = null;
        wizardState.error = null;
        renderMobileWizardSheet();
      } else if (action === 'preview') {
        wizardState.loading = true;
        wizardState.loadingMessage = 'Comparing computer and phone data (read-only)...';
        wizardState.error = null;
        renderMobileWizardSheet();
        try {
          const preview = await api.previewInitialSync(
            wizardState.peerDeviceId,
            wizardState.strategy
          );
          wizardState.preview = preview;
          wizardState.resolutions = {};
          wizardState.step = 'preview';
        } catch (err) {
          wizardState.error = err instanceof Error ? err.message : String(err);
        } finally {
          wizardState.loading = false;
          renderMobileWizardSheet();
        }
      } else if (action === 'confirm') {
        const resolutions = Object.entries(wizardState.resolutions).map(([conflictId, val]) => ({
          conflictId,
          choice: val.choice,
          manual: val.choice === 'manual_merge' ? val.manual || {} : null,
        }));
        wizardState.loading = true;
        wizardState.loadingMessage =
          'Creating pre-sync backups and committing synchronization atomically...';
        wizardState.error = null;
        renderMobileWizardSheet();
        try {
          const res = await api.executeInitialSync(
            wizardState.peerDeviceId,
            wizardState.strategy,
            resolutions
          );
          wizardSheet?.classList.add('hidden');
          await refreshData();
          await refreshHistoryStatus();
          await refreshMeta();
          render();
          showToast(
            `Initial sync complete! (+${res.addedCount} / ~${res.updatedCount}, backups saved)`
          );
        } catch (err) {
          wizardState.loading = false;
          wizardState.error = err instanceof Error ? err.message : String(err);
          renderMobileWizardSheet();
        }
      }
    });
  });
}

function openInitialSyncWizard(peerDeviceId, peerName) {
  backController.notifyLeftHome();
  wizardState.peerDeviceId = peerDeviceId;
  wizardState.peerName = peerName || 'Computer';
  wizardState.step = 'choose';
  wizardState.strategy = 'merge_both';
  wizardState.preview = null;
  wizardState.resolutions = {};
  wizardState.loading = false;
  wizardState.error = null;
  wizardSheet?.classList.remove('hidden');
  renderMobileWizardSheet();
}

async function closeInitialSyncWizard(cancelled = true) {
  wizardSheet?.classList.add('hidden');
  if (cancelled) {
    try {
      await api.cancelInitialSync();
      await refreshMeta();
      render();
      showToast('Initial sync canceled. No data was modified.');
    } catch {
      // Ignore cancel cleanup errors
    }
  }
}

document.getElementById('pair-sheet-close')?.addEventListener('click', closeMobilePairSheet);
pairSheet?.addEventListener('click', (e) => {
  if (e.target === pairSheet) closeMobilePairSheet();
});

document
  .getElementById('wizard-sheet-close')
  ?.addEventListener('click', () => closeInitialSyncWizard(true));
wizardSheet?.addEventListener('click', (e) => {
  if (e.target === wizardSheet) closeInitialSyncWizard(true);
});

document.querySelectorAll('#m-kind-switch .seg-opt').forEach((b) => {
  b.addEventListener('click', () => {
    state.sheetKind = b.getAttribute('data-kind') || 'checklist';
    syncCreateSheetUi();
  });
});

document.querySelectorAll('#m-recurrence-switch .seg-opt').forEach((b) => {
  b.addEventListener('click', () => {
    state.sheetRecurrence = b.getAttribute('data-rec') || 'daily';
    syncCreateSheetUi();
  });
});

document.querySelectorAll('#m-swatches .m-swatch').forEach((s) => {
  s.addEventListener('click', () => {
    state.sheetColor = s.getAttribute('data-color') || 'butter';
    syncCreateSheetUi();
  });
});

createForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const titleVal = document.getElementById('m-input-title')?.value?.trim();
  if (!titleVal) return;

  const tasksRaw = document.getElementById('m-input-tasks')?.value || '';
  const initialTasks = tasksRaw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const created = await api.createNote(
    {
      title: titleVal,
      kind: state.sheetKind,
      content: state.sheetKind === 'text' ? document.getElementById('m-input-content')?.value || '' : '',
      recurrence:
        state.sheetKind === 'checklist'
          ? state.sheetRecurrence === 'none'
            ? null
            : state.sheetRecurrence
          : null,
      color: state.sheetColor,
      pinned: false,
      alwaysOnTop: false,
      initialTasks: state.sheetKind === 'checklist' ? initialTasks : [],
    },
    false
  );

  closeCreateSheet();
  await refreshData();
  await refreshHistoryStatus();
  if (created?.id) {
    await openEditor(created.id);
  }
  showToast(`Created "${titleVal}".`);
});

importInput?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!Array.isArray(parsed.notes) || !Array.isArray(parsed.tasks)) {
      throw new Error('Invalid backup format.');
    }
    await api.importBackup(parsed);
    state.openNoteId = null;
    await refreshData();
    await refreshHistoryStatus();
    await refreshMeta();
    showToast('Backup restored successfully.');
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to import backup.');
  } finally {
    importInput.value = '';
  }
});

// External hardware keyboard Undo/Redo support (never hijacks transient search/sheet/task inputs)
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (
    !createSheet?.classList.contains('hidden') ||
    !pairSheet?.classList.contains('hidden') ||
    !wizardSheet?.classList.contains('hidden')
  ) {
    return;
  }

  const active = document.activeElement;
  const isEditorField =
    active && (active.id === 'editor-title-input' || active.id === 'editor-textarea');
  const isOtherInput =
    active &&
    !isEditorField &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' ||
      active.isContentEditable);

  if (isOtherInput) return;

  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    e.preventDefault();
    performUndo();
  } else if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) {
    e.preventDefault();
    performRedo();
  }
});

// ============================================================================
// Android System Back Navigation & Double-Press-to-Exit Controller
// ============================================================================
function getActiveMobileOverlay() {
  if (wizardSheet && !wizardSheet.classList.contains('hidden')) return 'wizard';
  if (pairSheet && !pairSheet.classList.contains('hidden')) return 'pair';
  if (createSheet && !createSheet.classList.contains('hidden')) return 'create';
  if (state.openNoteId && state.showColorDrawer) return 'color_drawer';
  return null;
}

async function closeMobileOverlay(overlay) {
  if (overlay === 'wizard') {
    if (wizardState.loading) {
      showToast('Please wait for synchronization to finish.', 2000);
      return false;
    }
    await closeInitialSyncWizard(true);
    return true;
  }
  if (overlay === 'pair') {
    closeMobilePairSheet();
    return true;
  }
  if (overlay === 'create') {
    closeCreateSheet();
    return true;
  }
  if (overlay === 'color_drawer') {
    await flushPendingEdits();
    state.showColorDrawer = false;
    render();
    return true;
  }
  return false;
}

const backController = createMobileBackController({
  getActiveTab: () => state.activeTab,
  setActiveTab: (tab) => {
    state.activeTab = tab;
  },
  getOpenNote: () =>
    state.openNoteId
      ? state.notes.find((n) => n.id === state.openNoteId) || { id: state.openNoteId, kind: null }
      : null,
  getActiveOverlay: getActiveMobileOverlay,
  closeOverlay: closeMobileOverlay,
  closeEditorAndReturn: async (targetTab, _openNote, commitReturnTab) => {
    await flushPendingEdits({ commitDraftNewTask: true });
    if (typeof commitReturnTab === 'function') {
      commitReturnTab();
    }
    state.openNoteId = null;
    state.editingTaskId = null;
    state.showColorDrawer = false;
    state.showAddDetails = false;
    if (targetTab === 'settings') {
      await refreshMeta();
    }
    render();
  },
  onTabNavigated: async (targetTab) => {
    if (targetTab === 'settings') {
      await refreshMeta();
    }
    render();
  },
  showExitToast: (message, durationMs) => showToast(message, durationMs),
  hideExitToast: () => hideToastIfMatching(EXIT_TOAST_MESSAGE),
  exitApp: async () => {
    await flushPendingEdits({ commitDraftNewTask: true });
    await exitMobileApp();
  },
});

let androidBackInitialized = false;
let unregisterAndroidBack = null;

async function setupAndroidBackNavigation() {
  if (androidBackInitialized) return;
  androidBackInitialized = true;
  try {
    unregisterAndroidBack = await registerAndroidBackHandler(() => {
      void backController.handleBackPress({ allowExit: true });
    });
  } catch (err) {
    androidBackInitialized = false;
    console.warn('[mobile] failed to register native Android back handler:', err);
  }
}

window.addEventListener('pagehide', () => {
  backController.dispose();
  if (typeof unregisterAndroidBack === 'function') {
    const cleanup = unregisterAndroidBack;
    unregisterAndroidBack = null;
    androidBackInitialized = false;
    void cleanup();
  }
});

// External hardware keyboard Escape support (closes overlays, editors, and secondary screens)
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  void backController.handleBackPress({ allowExit: false });
});

// Initialize Mobile App
(async function init() {
  setupViewportKeyboardHandling();
  await setupAndroidBackNavigation();
  await refreshMeta();
  await refreshData();
  await refreshHistoryStatus();

  await onAppEvent('notes-changed', () => refreshData({ preserveEditorInputs: true }));
  await onAppEvent('preferences-changed', () => refreshData({ preserveEditorInputs: true }));
  await onAppEvent('history-changed', (status) => {
    if (status && typeof status === 'object') {
      state.historyStatus = status;
      syncHistoryButtons();
    } else {
      refreshHistoryStatus();
    }
  });
  await onAppEvent('history-applied', async () => {
    await refreshData({ forceSyncEditor: true });
    await refreshMeta();
  });
  await onAppEvent('sync-state-changed', async () => {
    await refreshMeta();
    const active = document.activeElement;
    const typingInSettings =
      active &&
      mainEl?.contains(active) &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
    if (state.activeTab === 'settings' && !state.openNoteId && !typingInSettings) {
      render();
    }
  });

  // Automatically re-evaluate local recurrence periods across midnight
  let lastLocalDay = new Date().toDateString();
  setInterval(() => {
    const today = new Date().toDateString();
    if (today !== lastLocalDay) {
      lastLocalDay = today;
      render({ forceSyncEditor: false });
    }
  }, 30_000);
})();

/**
 * Smart Sticky Notes — Touch-First Android Mobile Controller (Vanilla JavaScript).
 * Shares the Tauri 2 Rust + SQLite backend and recurrence engine with Linux Desktop.
 */
import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import {
  getPeriodKey,
  getRecentPeriods,
  getResetCountdown,
  WEEKDAY_NAMES,
} from './recurrence.js';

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

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  systemInfo: null,
  syncStatus: null,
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
  checklistsFilter: 'all', // all | regular | daily | weekly | monthly
  historyRecurrence: 'daily', // daily | weekly | monthly
  editorTaskFilter: 'all', // all | pending | completed
  editingTaskId: null,
  showColorDrawer: false,
  showAddDetails: false,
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
const toastEl = document.getElementById('mobile-toast');
const importInput = document.getElementById('mobile-import-input');

let toastTimer = null;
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

function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 2500);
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

function getCompletedSet(note) {
  if (note.kind !== 'checklist') return new Set();
  if (!note.recurrence) {
    const set = new Set();
    for (const t of state.tasks) {
      if (t.noteId === note.id && t.completed) set.add(t.id);
    }
    return set;
  }
  const key = getPeriodKey(note.recurrence, new Date(), state.preferences.weeklyResetDay);
  const set = new Set();
  for (const c of state.completions) {
    if (c.noteId === note.id && c.periodKey === key) set.add(c.taskId);
  }
  return set;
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
  if (!s || !s.protocolImplemented) {
    syncLabelEl.textContent = 'Local';
    syncTriggerBtn.title = 'Local SQLite storage — tap to inspect LAN sync readiness';
    syncTriggerBtn.setAttribute('aria-label', 'Synchronization status: Local only');
    return;
  }
  syncLabelEl.textContent = s.connectionStatus || 'Local';
}

function clearPendingTimers() {
  clearTimeout(titleSaveTimer);
  clearTimeout(contentSaveTimer);
  titleSaveTimer = null;
  contentSaveTimer = null;
}

async function flushPendingEdits() {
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

  const patch = { id: noteId };
  let hasChanges = false;

  if (pendingTitleDraft !== null) {
    const nextTitle = pendingTitleDraft.trim() || 'Untitled Note';
    if (nextTitle !== current.title) {
      patch.title = nextTitle;
      hasChanges = true;
    }
    pendingTitleDraft = null;
  }

  if (pendingContentDraft !== null) {
    if (pendingContentDraft !== (current.content || '')) {
      patch.content = pendingContentDraft;
      hasChanges = true;
    }
    pendingContentDraft = null;
  }

  pendingEditorNoteId = null;

  if (hasChanges) {
    await api.updateNote(patch);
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
    const [sys, sync] = await Promise.all([api.getSystemInfo(), api.getSyncStatus()]);
    state.systemInfo = sys;
    state.syncStatus = sync;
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
  await flushPendingEdits();
  state.openNoteId = noteId;
  state.editorTaskFilter = 'all';
  state.editingTaskId = null;
  state.showColorDrawer = false;
  state.showAddDetails = false;
  render({ forceSyncEditor: true });
}

async function closeEditor() {
  await flushPendingEdits();
  state.openNoteId = null;
  state.editingTaskId = null;
  state.showColorDrawer = false;
  state.showAddDetails = false;
  render();
}

function syncChrome() {
  const inEditor = Boolean(state.openNoteId);
  backBtn?.classList.toggle('hidden', !inEditor);
  brandMark?.classList.toggle('hidden', inEditor);
  mainEl?.classList.toggle('editor-mode', inEditor);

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
  const isChecklist = note.kind === 'checklist';
  const noteTasks = isChecklist ? getNoteTasks(note.id) : [];
  const doneSet = isChecklist ? getCompletedSet(note) : new Set();
  const done = noteTasks.filter((t) => doneSet.has(t.id)).length;
  const total = noteTasks.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  const metaParts = [];
  if (isChecklist) {
    metaParts.push(
      note.recurrence
        ? note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)
        : 'Regular'
    );
    metaParts.push(`${done}/${total} done`);
    if (note.recurrence) {
      metaParts.push(getResetCountdown(note.recurrence, state.preferences.weeklyResetDay, new Date()));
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
      if (!note) return;
      const periodKey = note.recurrence
        ? getPeriodKey(note.recurrence, new Date(), state.preferences.weeklyResetDay)
        : '';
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
      if (state.checklistsFilter === 'regular') return !n.recurrence;
      if (['daily', 'weekly', 'monthly'].includes(state.checklistsFilter)) {
        return n.recurrence === state.checklistsFilter;
      }
      return true;
    });

  const filters = [
    { id: 'all', label: 'All' },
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
  const isChecklist = note.kind === 'checklist';
  const noteTasks = isChecklist ? getNoteTasks(note.id) : [];
  const doneSet = isChecklist ? getCompletedSet(note) : new Set();
  const doneCount = noteTasks.filter((t) => doneSet.has(t.id)).length;
  const totalCount = noteTasks.length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  let metaText = 'Sticky Note';
  if (isChecklist) {
    if (note.recurrence) {
      const recCap = note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1);
      const resetText = getResetCountdown(
        note.recurrence,
        state.preferences.weeklyResetDay,
        new Date()
      );
      metaText = `${recCap} · ${doneCount}/${totalCount} done · ${resetText}`;
    } else {
      metaText = `Regular Checklist · ${doneCount}/${totalCount} done`;
    }
  }

  const visibleTasks = noteTasks.filter((t) => {
    const isDone = doneSet.has(t.id);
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

  const bodyHtml = isChecklist
    ? `
      <div class="editor-body-scroll">
        <div class="m-bar-track"><div class="m-bar-fill" style="width: ${pct}%;"></div></div>

        <div class="editor-filter-row">
          ${[
            { id: 'all', label: `All (${totalCount})` },
            { id: 'pending', label: `Pending (${totalCount - doneCount})` },
            { id: 'completed', label: `Done (${doneCount})` },
          ]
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
                          <div class="m-task-edit-actions">
                            <button type="button" class="m-btn m-btn-secondary" data-cancel-task-edit>Cancel</button>
                            <button type="submit" class="m-btn m-btn-primary">Save</button>
                          </div>
                        </form>
                      `;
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
  mainEl.querySelector('#btn-editor-color')?.addEventListener('click', () => {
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
      const periodKey = note.recurrence
        ? getPeriodKey(note.recurrence, new Date(), state.preferences.weeklyResetDay)
        : '';
      await api.toggleTaskCompletion(note.id, taskId, periodKey);
      await refreshData({ forceSyncEditor: true });
      await refreshHistoryStatus();
    });
  });

  mainEl.querySelectorAll('[data-edit-task]').forEach((el) => {
    el.addEventListener('click', () => {
      state.editingTaskId = el.getAttribute('data-edit-task');
      render();
      const titleField = mainEl.querySelector('[data-edit-task-form] input[name="title"]');
      titleField?.focus();
    });
  });

  mainEl.querySelector('[data-cancel-task-edit]')?.addEventListener('click', () => {
    state.editingTaskId = null;
    render();
  });

  mainEl.querySelector('[data-edit-task-form]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const taskId = form.getAttribute('data-edit-task-form');
    const titleVal = form.querySelector('input[name="title"]')?.value?.trim();
    const detailsVal = form.querySelector('input[name="details"]')?.value?.trim() || '';
    if (!titleVal) return;
    await api.updateTask({ id: taskId, title: titleVal, details: detailsVal });
    state.editingTaskId = null;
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
    render();
    if (state.showAddDetails) {
      mainEl.querySelector('#editor-new-task-details')?.focus();
    }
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
    });
    state.showAddDetails = false;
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
    protocolImplemented: false,
    stateLabel: 'Local only (LAN sync protocol pending)',
    connectionStatus: 'Not paired',
    deviceId: 'Initializing...',
    deviceName: 'Android Device',
    platform: 'android',
    role: 'client',
    lastSyncAt: null,
    trackedEntities: 0,
    tombstoneCount: 0,
    latestChangeSeq: 0,
  };
  const archivedNotes = state.notes.filter((n) => n.archived);
  const roleLabel = sync.role === 'server' ? 'Server (Desktop Host)' : 'Client (Mobile)';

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
          <div class="m-setting-label">Daily Task Notifications</div>
          <div class="m-setting-hint">Notify when daily checklist items remain pending</div>
        </div>
        <input id="m-pref-notif" class="m-switch" type="checkbox" ${p.enableNotifications ? 'checked' : ''} />
      </div>

      <div class="m-setting-row">
        <div class="m-setting-text">
          <div class="m-setting-label">Check Daily Tasks Now</div>
          <div class="m-setting-hint">Verify pending daily items and trigger a reminder</div>
        </div>
        <button id="m-btn-check-notif" type="button" class="m-btn m-btn-secondary">Check</button>
      </div>
    </section>

    <div class="m-section-title" id="sync-settings-section">Synchronization (Linux ↔ Android LAN)</div>
    <section class="m-group">
      <div class="m-setting-row stacked">
        <div class="m-sync-kv">
          <div class="m-sync-kv-line">
            <span>Status</span>
            <strong>${escapeHtml(sync.stateLabel)}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Connection</span>
            <strong>${escapeHtml(sync.connectionStatus)}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Last Sync</span>
            <strong>${escapeHtml(sync.lastSyncAt || 'Never')}</strong>
          </div>
          <div class="m-sync-kv-line">
            <span>Device Role</span>
            <strong>${escapeHtml(roleLabel)}</strong>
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

      <div class="m-setting-row stacked">
        <div class="m-setting-text">
          <div class="m-setting-label">Device Name</div>
          <div class="m-setting-hint">Shown to your Linux desktop when LAN pairing is enabled</div>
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
            Pair Device
          </button>
          <button
            id="m-btn-sync-now"
            type="button"
            class="m-btn m-btn-primary"
            style="flex: 1;"
            ${sync.protocolImplemented ? '' : 'disabled'}
            title="${sync.protocolImplemented ? 'Synchronize with paired device' : 'Disabled until LAN sync transport is implemented'}"
          >
            Sync Now
          </button>
        </div>
        <div class="m-setting-hint">
          Sync metadata (UUIDs, monotonic versions, tombstones, and change cursors) is active in local SQLite. Manual Sync remains disabled until Phase 2 LAN transport is implemented.
        </div>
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

  mainEl.querySelector('#m-btn-check-notif')?.addEventListener('click', async () => {
    const pending = await api.sendDailyReminder();
    showToast(pending > 0 ? `${pending} daily task(s) still pending.` : 'All daily tasks completed.');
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

  mainEl.querySelector('#m-btn-pair-device')?.addEventListener('click', () => {
    pairSheet?.classList.remove('hidden');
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

function render({ forceSyncEditor = false } = {}) {
  syncChrome();
  if (state.openNoteId) {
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

  if (state.activeTab === 'notes') renderNotesTab();
  else if (state.activeTab === 'checklists') renderChecklistsTab();
  else if (state.activeTab === 'history') renderHistoryTab();
  else renderSettingsTab();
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
  let baselineHeight = window.innerHeight;

  const updateViewport = () => {
    const vv = window.visualViewport;
    if (!vv) return;
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    const heightDelta = baselineHeight - vv.height;
    const keyboardOpen = heightDelta > 130;
    document.body.classList.toggle('keyboard-open', keyboardOpen);
  };

  window.addEventListener('orientationchange', () => {
    setTimeout(() => {
      baselineHeight = window.innerHeight;
      updateViewport();
    }, 250);
  });

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateViewport);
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
        try {
          target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } catch {
          // Ignore unsupported smooth scroll
        }
      }, 180);
    }
  });
}

// ============================================================================
// Static Listeners & Initialization
// ============================================================================
backBtn?.addEventListener('click', closeEditor);
undoBtn?.addEventListener('click', performUndo);
redoBtn?.addEventListener('click', performRedo);

syncTriggerBtn?.addEventListener('click', async () => {
  await flushPendingEdits();
  state.openNoteId = null;
  state.activeTab = 'settings';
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
    await flushPendingEdits();
    state.openNoteId = null;
    state.activeTab = targetTab;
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

document.getElementById('pair-sheet-close')?.addEventListener('click', () => {
  pairSheet?.classList.add('hidden');
});
document.getElementById('pair-sheet-ok')?.addEventListener('click', () => {
  pairSheet?.classList.add('hidden');
});
pairSheet?.addEventListener('click', (e) => {
  if (e.target === pairSheet) pairSheet.classList.add('hidden');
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
  if (!createSheet?.classList.contains('hidden') || !pairSheet?.classList.contains('hidden')) {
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

// Handle browser/Android back gesture when inside editor or sheet
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!createSheet?.classList.contains('hidden')) {
    closeCreateSheet();
  } else if (!pairSheet?.classList.contains('hidden')) {
    pairSheet.classList.add('hidden');
  } else if (state.openNoteId) {
    closeEditor();
  }
});

// Initialize Mobile App
(async function init() {
  setupViewportKeyboardHandling();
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

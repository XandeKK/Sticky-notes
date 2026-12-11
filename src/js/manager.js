import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import {
  getRecentPeriods,
  getResetCountdown,
  hasExplicitTaskSchedule,
  isTaskCompletedForDate,
  isTaskScheduledForDate,
  WEEKDAY_NAMES,
} from './recurrence.js';
import {
  formatSyncTimestamp,
  mountSafeQrSvg,
  renderPeersListHtml,
  renderPersistedConflictsHtml,
  renderSyncBackupsHtml,
  renderSyncHistoryHtml,
  syncStatusTone,
} from './sync-ui.js';

const initialTabParam = new URLSearchParams(window.location.search).get('tab');

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  systemInfo: null,
  syncStatus: null,
  syncServerInfo: null,
  syncPeers: [],
  syncHistory: [],
  syncBackups: [],
  syncConflicts: [],
  activeTab: ['notes', 'history', 'archive', 'settings'].includes(initialTabParam)
    ? initialTabParam
    : 'notes',
  searchQuery: '',
  categoryFilter: 'all', // all | regular | daily | weekly | monthly | text
  historyRecurrence: 'daily',
  modalKind: 'checklist',
  modalRecurrence: 'daily', // none | daily | weekly | monthly
  modalColor: 'butter',
  sidebarVisibility: 'collapsed', // hidden | collapsed | expanded
  historyStatus: {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    undoCount: 0,
    redoCount: 0,
  },
};

let historyActionInFlight = false;

function syncHistoryButtons() {
  const undoBtn = document.getElementById('btn-undo');
  const redoBtn = document.getElementById('btn-redo');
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

async function refreshHistoryStatus() {
  try {
    const status = await api.getHistoryStatus();
    if (status) {
      state.historyStatus = status;
      syncHistoryButtons();
    }
  } catch (err) {
    console.warn('[manager] failed to refresh history status:', err);
  }
}

async function performUndo() {
  if (historyActionInFlight) return;
  historyActionInFlight = true;
  try {
    const res = await api.undo();
    if (res?.status) {
      state.historyStatus = res.status;
      syncHistoryButtons();
    }
    if (res?.performed) {
      await refreshData();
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
    const res = await api.redo();
    if (res?.status) {
      state.historyStatus = res.status;
      syncHistoryButtons();
    }
    if (res?.performed) {
      await refreshData();
      showToast(`Redid: ${res.label || 'action'}`);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Redo failed.');
  } finally {
    historyActionInFlight = false;
  }
}

function syncSidebarToggleButtons() {
  const isHidden = state.sidebarVisibility === 'hidden';
  const navBtn = document.getElementById('btn-toggle-sidebar');
  if (navBtn) {
    navBtn.textContent = isHidden ? 'Show Sidebar' : 'Hide Sidebar';
    navBtn.setAttribute('aria-pressed', String(!isHidden));
    navBtn.title = isHidden
      ? 'Show Desktop Edge Sidebar'
      : 'Hide Desktop Edge Sidebar';
  }
  const settingsBtn = document.getElementById('btn-settings-toggle-sidebar');
  if (settingsBtn) {
    settingsBtn.textContent = isHidden ? 'Show Sidebar' : 'Hide Sidebar';
    settingsBtn.setAttribute('aria-pressed', String(!isHidden));
  }
}

const mainEl = document.getElementById('manager-main');
const toastEl = document.getElementById('toast');
const createModal = document.getElementById('create-modal');
const createForm = document.getElementById('create-form');
const importInput = document.getElementById('import-file-input');

let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('visible'), 2500);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function applyTheme() {
  document.documentElement.setAttribute(
    'data-theme',
    state.preferences.theme === 'dark' ? 'dark' : 'light'
  );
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

function computeRecurrenceTotals(rec) {
  const recNotes = state.notes.filter(
    (n) => !n.archived && n.kind === 'checklist' && n.recurrence === rec
  );
  let done = 0;
  let total = 0;
  for (const n of recNotes) {
    const nTasks = state.tasks.filter((t) => t.noteId === n.id);
    const doneSet = getCompletedSet(n);
    total += nTasks.length;
    done += nTasks.filter((t) => doneSet.has(t.id)).length;
  }
  return { done, total };
}

function progressRingSvg(done, total, colorHex) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const r = 16;
  const c = 2 * Math.PI * r;
  const offset = c - (pct / 100) * c;
  return `
    <div class="ring-wrap" aria-label="${done} of ${total} tasks completed">
      <svg width="40" height="40" viewBox="0 0 40 40">
        <circle cx="20" cy="20" r="${r}" fill="none" stroke="var(--bg-subtle)" stroke-width="3.5" />
        <circle cx="20" cy="20" r="${r}" fill="none" stroke="${colorHex}" stroke-width="3.5"
          stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" stroke-linecap="round" />
      </svg>
      <span class="ring-pct tabular">${pct}%</span>
    </div>
  `;
}

function renderNotesTab() {
  const now = new Date();
  const daily = computeRecurrenceTotals('daily');
  const weekly = computeRecurrenceTotals('weekly');
  const monthly = computeRecurrenceTotals('monthly');

  const q = state.searchQuery.trim().toLowerCase();
  const activeNotes = state.notes
    .filter((n) => !n.archived)
    .filter((n) => {
      if (state.categoryFilter === 'text') return n.kind === 'text';
      if (state.categoryFilter === 'regular') return n.kind === 'checklist' && !n.recurrence;
      if (['daily', 'weekly', 'monthly'].includes(state.categoryFilter)) {
        return n.kind === 'checklist' && n.recurrence === state.categoryFilter;
      }
      return true;
    })
    .filter((n) => {
      if (!q) return true;
      if (n.title.toLowerCase().includes(q) || (n.content || '').toLowerCase().includes(q)) {
        return true;
      }
      return state.tasks.some(
        (t) =>
          t.noteId === n.id &&
          (t.title.toLowerCase().includes(q) || (t.details || '').toLowerCase().includes(q))
      );
    });

  const stripHtml = `
    <section class="progress-strip" aria-label="Recurring checklist progress">
      ${[
        { id: 'daily', label: 'Daily', stats: daily, color: '#d97706' },
        { id: 'weekly', label: 'Weekly', stats: weekly, color: '#16a34a' },
        { id: 'monthly', label: 'Monthly', stats: monthly, color: '#2563eb' },
      ]
        .map(
          (item) => `
        <button type="button" class="progress-card ${state.categoryFilter === item.id ? 'active-filter' : ''}" data-filter-card="${item.id}">
          <div>
            <div class="progress-label">${item.label}</div>
            <div class="progress-count tabular">${item.stats.done}/${item.stats.total}</div>
            <div class="progress-reset">${escapeHtml(getResetCountdown(item.id, state.preferences.weeklyResetDay, now))}</div>
          </div>
          ${progressRingSvg(item.stats.done, item.stats.total, item.color)}
        </button>
      `
        )
        .join('')}
    </section>
  `;

  const toolbarHtml = `
    <div class="toolbar-row">
      <input id="search-input" class="search-input" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="Search notes and tasks..." aria-label="Search notes and tasks" />
      <select id="category-select" class="filter-select" aria-label="Filter notes">
        <option value="all" ${state.categoryFilter === 'all' ? 'selected' : ''}>All notes</option>
        <option value="regular" ${state.categoryFilter === 'regular' ? 'selected' : ''}>Regular checklists</option>
        <option value="daily" ${state.categoryFilter === 'daily' ? 'selected' : ''}>Daily checklists</option>
        <option value="weekly" ${state.categoryFilter === 'weekly' ? 'selected' : ''}>Weekly checklists</option>
        <option value="monthly" ${state.categoryFilter === 'monthly' ? 'selected' : ''}>Monthly checklists</option>
        <option value="text" ${state.categoryFilter === 'text' ? 'selected' : ''}>Plain notes</option>
      </select>
    </div>
  `;

  const listHtml =
    activeNotes.length === 0
      ? `<div class="empty-box">No notes match this filter. Create a new sticky note or checklist to open it on your desktop.</div>`
      : `<div class="notes-list">
          ${activeNotes
            .map((note) => {
              const isChecklist = note.kind === 'checklist';
              const noteTasks = isChecklist ? state.tasks.filter((t) => t.noteId === note.id) : [];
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

              const recBase = isChecklist
                ? note.recurrence
                  ? `${note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)} · ${done}/${total} done`
                  : `Regular Checklist · ${done}/${total} done`
                : 'Plain note';
              const recLabel =
                dueTodayPending > 0 ? `${recBase} · ${dueTodayPending} due today` : recBase;
              const statusLabel = note.isHidden ? 'Hidden' : note.alwaysOnTop ? 'On desktop · On top' : 'On desktop';

              return `
                <article class="note-row" data-note-id="${escapeHtml(note.id)}">
                  <div class="note-row-top">
                    <div class="note-row-identity" data-open-note="${escapeHtml(note.id)}" title="Click to open or focus floating desktop window">
                      <span class="color-chip" data-color="${escapeHtml(note.color)}"></span>
                      <div class="note-row-info">
                        <h3 class="note-row-title">${escapeHtml(note.title)}</h3>
                        <div class="note-row-meta">${escapeHtml(recLabel)} · ${escapeHtml(statusLabel)}</div>
                      </div>
                    </div>
                    <div class="note-row-actions">
                      <button type="button" class="btn btn-secondary" style="padding: 4px 9px; font-size: 11.5px;" data-toggle-window="${escapeHtml(note.id)}">
                        ${note.isHidden ? 'Show' : 'Focus'}
                      </button>
                      <button type="button" class="icon-btn ${note.pinned ? 'active' : ''}" data-pin-note="${escapeHtml(note.id)}" title="${note.pinned ? 'Unpin' : 'Pin in manager'}">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>
                        </svg>
                      </button>
                      <button type="button" class="icon-btn" data-archive-note="${escapeHtml(note.id)}" title="Archive note">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>
                        </svg>
                      </button>
                      <button type="button" class="icon-btn btn-danger" data-delete-note="${escapeHtml(note.id)}" title="Delete note permanently">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>
                        </svg>
                      </button>
                    </div>
                  </div>
                  ${
                    isChecklist
                      ? `<div class="mini-bar-track"><div class="mini-bar-fill" style="width: ${pct}%;"></div></div>`
                      : note.content
                        ? `<p class="note-row-preview">${escapeHtml(note.content)}</p>`
                        : ''
                  }
                </article>
              `;
            })
            .join('')}
        </div>`;

  mainEl.innerHTML = stripHtml + toolbarHtml + listHtml;

  // Bind note list interactions
  mainEl.querySelectorAll('[data-filter-card]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-filter-card');
      state.categoryFilter = state.categoryFilter === target ? 'all' : target;
      render();
    });
  });

  const searchInput = mainEl.querySelector('#search-input');
  searchInput?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    render();
    const nextInput = mainEl.querySelector('#search-input');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
    }
  });

  mainEl.querySelector('#category-select')?.addEventListener('change', (e) => {
    state.categoryFilter = e.target.value;
    render();
  });

  mainEl.querySelectorAll('[data-open-note], [data-toggle-window]').forEach((el) => {
    el.addEventListener('click', async () => {
      const id = el.getAttribute('data-open-note') || el.getAttribute('data-toggle-window');
      await api.openNoteWindow(id);
    });
  });

  mainEl.querySelectorAll('[data-pin-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-pin-note');
      const note = state.notes.find((n) => n.id === id);
      if (!note) return;
      await api.updateNote({ id, pinned: !note.pinned });
      await refreshData();
    });
  });

  mainEl.querySelectorAll('[data-archive-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-archive-note');
      await api.updateNote({ id, archived: true });
      await refreshData();
      showToast('Note moved to Archive.');
    });
  });

  mainEl.querySelectorAll('[data-delete-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-note');
      await api.deleteNote(id);
      await refreshData();
      showToast('Note deleted.');
    });
  });
}

function renderHistoryTab() {
  const rec = state.historyRecurrence;
  const count = rec === 'daily' ? 10 : rec === 'weekly' ? 6 : 6;
  const periods = getRecentPeriods(rec, count, state.preferences.weeklyResetDay, new Date());
  const checklists = state.notes.filter((n) => n.kind === 'checklist' && n.recurrence === rec);
  const activeTaskIds = new Set(
    state.tasks
      .filter((t) => checklists.some((c) => !c.archived && c.id === t.noteId))
      .map((t) => t.id)
  );

  const controlsHtml = `
    <div class="history-controls">
      <div class="segmented three" style="width: 240px;">
        ${['daily', 'weekly', 'monthly']
          .map(
            (r) =>
              `<button type="button" class="seg-opt ${rec === r ? 'active' : ''}" data-hist-rec="${r}">${
                r.charAt(0).toUpperCase() + r.slice(1)
              }</button>`
          )
          .join('')}
      </div>
      <span style="font-size: 12px; color: var(--text-muted);">Stored in local SQLite</span>
    </div>
  `;

  const periodsHtml = periods
    .map((p) => {
      const recs = state.completions.filter(
        (c) => c.recurrence === rec && c.periodKey === p.periodKey
      );
      const done = recs.length;
      const denom = Math.max(activeTaskIds.size, done);
      const pct = denom > 0 ? Math.round((done / denom) * 100) : 0;

      const itemsHtml =
        recs.length === 0
          ? `<li class="period-task-item"><span>No tasks completed in this period</span></li>`
          : recs
              .map(
                (r) => `
              <li class="period-task-item done">
                <span>✓ ${escapeHtml(r.taskTitleSnapshot)}</span>
                <span class="tabular" style="font-size: 11px; color: var(--text-muted);">Done</span>
              </li>`
              )
              .join('');

      return `
        <article class="period-card">
          <div class="period-head">
            <span class="period-name">${escapeHtml(p.label)}</span>
            <span class="period-ratio tabular">${done}/${denom} (${pct}%)</span>
          </div>
          <div class="mini-bar-track"><div class="mini-bar-fill" style="width: ${pct}%;"></div></div>
          <ul class="period-tasks">${itemsHtml}</ul>
        </article>
      `;
    })
    .join('');

  mainEl.innerHTML = controlsHtml + `<div class="period-list">${periodsHtml}</div>`;

  mainEl.querySelectorAll('[data-hist-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.historyRecurrence = btn.getAttribute('data-hist-rec');
      render();
    });
  });
}

function renderArchiveTab() {
  const archived = state.notes.filter((n) => n.archived);
  if (archived.length === 0) {
    mainEl.innerHTML = `<div class="empty-box">Archive is empty. Archived notes retain their completion history and can be restored anytime.</div>`;
    return;
  }

  mainEl.innerHTML = `
    <div class="notes-list">
      ${archived
        .map(
          (note) => `
        <article class="note-row">
          <div class="note-row-top">
            <div class="note-row-identity" style="cursor: default;">
              <span class="color-chip" data-color="${escapeHtml(note.color)}"></span>
              <div class="note-row-info">
                <h3 class="note-row-title">${escapeHtml(note.title)}</h3>
                <div class="note-row-meta">${
                  note.kind === 'checklist'
                    ? note.recurrence
                      ? `${escapeHtml(note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1))} checklist`
                      : 'Regular checklist'
                    : 'Plain note'
                } · Archived</div>
              </div>
            </div>
            <div class="note-row-actions">
              <button type="button" class="btn btn-secondary" style="padding: 4px 10px; font-size: 11.5px;" data-restore-note="${escapeHtml(note.id)}">Restore</button>
              <button type="button" class="btn btn-danger" style="padding: 4px 8px; font-size: 11.5px;" data-delete-note="${escapeHtml(note.id)}">Delete</button>
            </div>
          </div>
        </article>
      `
        )
        .join('')}
    </div>
  `;

  mainEl.querySelectorAll('[data-restore-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-restore-note');
      await api.updateNote({ id, archived: false });
      await api.openNoteWindow(id);
      await refreshData();
      showToast('Note restored to desktop.');
    });
  });

  mainEl.querySelectorAll('[data-delete-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-note');
      await api.deleteNote(id);
      await refreshData();
      showToast('Note permanently deleted.');
    });
  });
}

async function refreshSystemInfo() {
  try {
    const [info, sync, serverInfo, peers, history, backups, conflicts] = await Promise.all([
      api.getSystemInfo(),
      api.getSyncStatus(),
      api.getSyncServerInfo().catch(() => null),
      api.getSyncPeers().catch(() => []),
      api.getSyncHistory(25).catch(() => []),
      api.getSyncBackups().catch(() => []),
      api.getSyncConflicts().catch(() => []),
    ]);
    state.systemInfo = info;
    state.syncStatus = sync;
    state.syncServerInfo = serverInfo;
    state.syncPeers = Array.isArray(peers) ? peers : [];
    state.syncHistory = Array.isArray(history) ? history : [];
    state.syncBackups = Array.isArray(backups) ? backups : [];
    state.syncConflicts = Array.isArray(conflicts) ? conflicts : [];
  } catch (err) {
    console.warn('[manager] failed to refresh system info:', err);
  }
}

function renderSettingsTab() {
  const p = state.preferences;
  const info = state.systemInfo || {
    displayServer: 'Detecting...',
    desktopEnv: 'Linux',
    altTabBehavior: 'Detecting...',
    sidebarPositionStatus: 'Pending',
    monitors: [],
    dbPath: '~/.local/share/smart-sticky-notes/notes.db',
  };

  const monitors = Array.isArray(info.monitors) ? info.monitors : [];
  const selectedMonitor = p.sidebarMonitor || 'primary';
  const hasSelectedMonitor =
    selectedMonitor === 'primary' || monitors.some((m) => m.name === selectedMonitor);

  const monitorOptions = [
    `<option value="primary" ${selectedMonitor === 'primary' ? 'selected' : ''}>Primary monitor (Auto)</option>`,
    ...monitors.map((m) => {
      const tag = m.isPrimary ? ' · Primary' : '';
      const scaleText = Number(m.scaleFactor || 1).toFixed(2).replace(/\.00$/, '');
      const label = `${m.name} (${m.logicalWidth}×${m.logicalHeight} @${scaleText}x${tag})`;
      return `<option value="${escapeHtml(m.name)}" ${selectedMonitor === m.name ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }),
    ...(!hasSelectedMonitor
      ? `<option value="${escapeHtml(selectedMonitor)}" selected>${escapeHtml(selectedMonitor)} (disconnected)</option>`
      : ''),
  ].join('');

  const collapsedWidth = Math.max(14, Math.min(64, Number(p.sidebarCollapsedWidth ?? 44)));
  const expandedWidth = Math.max(220, Math.min(400, Number(p.sidebarWidth ?? 280)));
  const edgeOffset = Math.max(0, Math.min(64, Number(p.sidebarEdgeOffset ?? 0)));
  const verticalOffset = Math.max(-300, Math.min(300, Number(p.sidebarVerticalOffset ?? 0)));
  const autoHideDelayMs = Math.max(150, Math.min(2000, Number(p.sidebarAutoHideDelayMs ?? 450)));
  const sidebarOpacity = Number(p.sidebarOpacity ?? 0.94);

  const monitorSummary =
    monitors.length > 0
      ? monitors
          .map((m) => {
            const scaleText = Number(m.scaleFactor || 1).toFixed(2).replace(/\.00$/, '');
            return `${m.name}: ${m.logicalWidth}×${m.logicalHeight} (${m.logicalX},${m.logicalY}) @${scaleText}x${m.isPrimary ? ' [primary]' : ''}`;
          })
          .join(' · ')
      : 'No monitor metadata reported yet';

  mainEl.innerHTML = `
    <div class="settings-layout">
      <div class="settings-header">
        <div>
          <h2 class="settings-header-title">Application & Desktop Sidebar Settings</h2>
          <div class="settings-header-sub">All preferences are saved to SQLite and applied to native desktop windows immediately</div>
        </div>
        <button id="btn-settings-toggle-sidebar" type="button" class="btn btn-secondary">${
          state.sidebarVisibility === 'hidden' ? 'Show Sidebar' : 'Hide Sidebar'
        }</button>
      </div>

      <div class="settings-scroll" id="settings-scroll">
        <div class="settings-section-title">Desktop Edge Sidebar — Position & Layout</div>
        <section class="settings-group">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Enable Desktop Edge Sidebar</div>
              <div class="settings-hint">Discreet quick-access launcher docked to your Linux desktop screen edge</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-enabled" type="checkbox" ${p.sidebarEnabled ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Target Monitor</div>
              <div class="settings-hint">Select which display hosts the floating sidebar (recalculates on monitor changes)</div>
            </div>
            <div class="settings-control">
              <select id="pref-sidebar-monitor" class="filter-select settings-select">
                ${monitorOptions}
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Screen Edge</div>
              <div class="settings-hint">Dock the sidebar to the left or right border of the selected monitor</div>
            </div>
            <div class="settings-control">
              <select id="pref-sidebar-pos" class="filter-select settings-select">
                <option value="right" ${p.sidebarPosition !== 'left' ? 'selected' : ''}>Right edge</option>
                <option value="left" ${p.sidebarPosition === 'left' ? 'selected' : ''}>Left edge</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Horizontal Alignment</div>
              <div class="settings-hint">Flush snaps directly to the monitor border; Floating adds a subtle desktop inset</div>
            </div>
            <div class="settings-control">
              <select id="pref-sidebar-halign" class="filter-select settings-select">
                <option value="edge" ${p.sidebarHorizontalAlign !== 'floating' ? 'selected' : ''}>Flush to screen edge</option>
                <option value="floating" ${p.sidebarHorizontalAlign === 'floating' ? 'selected' : ''}>Floating with edge gap</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Vertical Alignment</div>
              <div class="settings-hint">Anchor the sidebar near the top, middle, or bottom of the monitor</div>
            </div>
            <div class="settings-control">
              <select id="pref-sidebar-valign" class="filter-select settings-select">
                <option value="top" ${p.sidebarVerticalAlign === 'top' ? 'selected' : ''}>Top</option>
                <option value="center" ${!['top', 'bottom'].includes(p.sidebarVerticalAlign) ? 'selected' : ''}>Center</option>
                <option value="bottom" ${p.sidebarVerticalAlign === 'bottom' ? 'selected' : ''}>Bottom</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Distance From Screen Edge</div>
              <div class="settings-hint">Fine horizontal margin from the monitor border (0px = flush edge)</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-edge-offset" class="settings-range" type="range" min="0" max="64" step="2" value="${edgeOffset}" />
              <span id="pref-sidebar-edge-offset-val" class="settings-range-val tabular">${edgeOffset}px</span>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Vertical Fine Offset</div>
              <div class="settings-hint">Shift up (negative) or down (positive) from the chosen vertical anchor; clamped on screen</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-offset" class="settings-range" type="range" min="-300" max="300" step="10" value="${verticalOffset}" />
              <span id="pref-sidebar-offset-val" class="settings-range-val tabular">${verticalOffset}px</span>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Expanded Sidebar Width</div>
              <div class="settings-hint">Native window width when the sidebar drawer is open</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-width" class="settings-range" type="range" min="220" max="400" step="10" value="${expandedWidth}" />
              <span id="pref-sidebar-width-val" class="settings-range-val tabular">${expandedWidth}px</span>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Collapsed Activation Strip Width</div>
              <div class="settings-hint">Always stays visible at the edge (14–35px slim grip handle, 36–64px icon rail)</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-collapsed-width" class="settings-range" type="range" min="14" max="64" step="2" value="${collapsedWidth}" />
              <span id="pref-sidebar-collapsed-width-val" class="settings-range-val tabular">${collapsedWidth}px</span>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Sidebar Opacity</div>
              <div class="settings-hint">Adjust translucency of the desktop edge launcher</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-opacity" class="settings-range" type="range" min="0.65" max="1" step="0.03" value="${sidebarOpacity}" />
              <span id="pref-sidebar-opacity-val" class="settings-range-val tabular">${Math.round(sidebarOpacity * 100)}%</span>
            </div>
          </div>
        </section>

        <div class="settings-section-title">Desktop Edge Sidebar — Auto-Hide & Interaction</div>
        <section class="settings-group">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Expand on Hover</div>
              <div class="settings-hint">Smoothly expand the native sidebar window when the cursor enters the edge strip</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-hover" type="checkbox" ${p.sidebarExpandOnHover ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Auto-Hide After Mouse Leaves</div>
              <div class="settings-hint">Collapse back to the activation strip after the delay expires unless pinned</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-autohide" type="checkbox" ${p.sidebarAutoHide ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Auto-Hide Collapse Delay</div>
              <div class="settings-hint">Grace period before collapsing; returning the cursor cancels the timer</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-delay" class="settings-range" type="range" min="150" max="2000" step="50" value="${autoHideDelayMs}" />
              <span id="pref-sidebar-delay-val" class="settings-range-val tabular">${autoHideDelayMs}ms</span>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Pin Sidebar Expanded</div>
              <div class="settings-hint">Disable automatic collapsing and keep the drawer open on your desktop</div>
            </div>
            <div class="settings-control">
              <input id="pref-sidebar-pinned" type="checkbox" ${p.sidebarPinned ? 'checked' : ''} />
            </div>
          </div>
        </section>

        <div class="settings-section-title">General & Sticky Notes</div>
        <section class="settings-group">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Theme</div>
              <div class="settings-hint">Applied across the manager, sidebar, and all floating sticky notes</div>
            </div>
            <div class="settings-control">
              <select id="pref-theme" class="filter-select">
                <option value="light" ${p.theme === 'light' ? 'selected' : ''}>Light</option>
                <option value="dark" ${p.theme === 'dark' ? 'selected' : ''}>Dark</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Weekly Reset Day</div>
              <div class="settings-hint">Weekly checklists begin a new local period on this day</div>
            </div>
            <div class="settings-control">
              <select id="pref-reset-day" class="filter-select">
                ${WEEKDAY_NAMES.map(
                  (name, idx) =>
                    `<option value="${idx}" ${Number(p.weeklyResetDay) === idx ? 'selected' : ''}>${name}</option>`
                ).join('')}
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Launch at System Startup</div>
              <div class="settings-hint">Registers an XDG autostart desktop entry on Linux</div>
            </div>
            <div class="settings-control">
              <input id="pref-autostart" type="checkbox" ${p.launchAtLogin ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Start Minimized to System Tray</div>
              <div class="settings-hint">Keeps floating notes visible while hiding the manager window</div>
            </div>
            <div class="settings-control">
              <input id="pref-start-min" type="checkbox" ${p.startMinimized ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Default Always on Top</div>
              <div class="settings-hint">New floating sticky notes stay above other desktop windows</div>
            </div>
            <div class="settings-control">
              <input id="pref-ontop" type="checkbox" ${p.defaultAlwaysOnTop ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Window Transparency</div>
              <div class="settings-hint">Enables compositor translucency on GNOME / KDE Plasma</div>
            </div>
            <div class="settings-control">
              <input id="pref-transparency" type="checkbox" ${p.windowTransparency ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Automatic Task Notifications</div>
              <div class="settings-hint">Send native Linux notifications automatically for due daily, weekday, and monthly tasks</div>
            </div>
            <div class="settings-control">
              <button id="btn-test-notif" type="button" class="btn btn-secondary" style="padding: 4px 8px; font-size: 11.5px;">Check Due Now</button>
              <input id="pref-notif" type="checkbox" ${p.enableNotifications ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Scheduled Task Reminders</div>
              <div class="settings-hint">Notify for weekday-specific (e.g., Monday/Tuesday) and monthly scheduled checklist items</div>
            </div>
            <div class="settings-control">
              <input id="pref-notify-scheduled" type="checkbox" ${p.notifyScheduledTasks !== false ? 'checked' : ''} />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Default Reminder Time</div>
              <div class="settings-hint">Local clock time used when a scheduled task does not specify a custom reminder time</div>
            </div>
            <div class="settings-control">
              <input id="pref-default-reminder-time" class="filter-select" type="time" value="${escapeHtml(p.defaultReminderTime || '09:00')}" />
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-label">Global New Note Shortcut</div>
              <div class="settings-hint">Spawns a floating note anywhere on your Linux desktop</div>
            </div>
            <div class="settings-control">
              <span class="tabular" style="font-size: 12px; color: var(--text-secondary);">Ctrl+Alt+N</span>
            </div>
          </div>
        </section>

        <div class="settings-section-title">Synchronization (Linux ↔ Android LAN Sync)</div>
        <section class="settings-group">
          ${(() => {
            const sync = state.syncStatus || {
              protocolImplemented: true,
              state: 'disconnected',
              stateLabel: 'Disconnected',
              connectionStatus: 'Not paired',
              deviceId: 'Initializing...',
              deviceName: 'Linux Desktop',
              role: 'server',
              pairedPeerName: null,
              initialSyncCompleted: false,
              autoSyncEnabled: true,
              lastSyncAt: null,
              trackedEntities: 0,
              tombstoneCount: 0,
              latestChangeSeq: 0,
              pendingChanges: 0,
              conflictCount: 0,
              serverHost: null,
              serverPort: 45821,
              progressMessage: null,
              lastError: null,
            };
            const srv = state.syncServerInfo || {
              running: Boolean(sync.serverHost),
              host: sync.serverHost || '127.0.0.1',
              port: sync.serverPort || 45821,
              mdnsActive: false,
              pendingRequests: [],
            };
            const pendingReqs = Array.isArray(srv.pendingRequests) ? srv.pendingRequests : [];
            const activePeers = (state.syncPeers || []).filter((peer) => !peer.revokedAt);
            const canSyncNow = activePeers.some((peer) => peer.initialSyncCompleted);
            const tone = syncStatusTone(sync.state);

            return `
              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-label">Synchronization Status</div>
                  <div class="settings-hint">
                    Connected Device: <strong>${escapeHtml(sync.pairedPeerName || 'None')}</strong> · Last Sync: ${escapeHtml(formatSyncTimestamp(sync.lastSyncAt))} · Pending Changes: <span class="tabular">${sync.pendingChanges || 0}</span>
                  </div>
                </div>
                <div class="settings-control">
                  <span class="sync-status-pill ${tone}">${escapeHtml(sync.stateLabel || 'Disconnected')}</span>
                </div>
              </div>

              ${
                sync.progressMessage
                  ? `<div class="settings-row"><div class="sync-alert info" style="width: 100%;">${escapeHtml(sync.progressMessage)}</div></div>`
                  : ''
              }
              ${
                sync.lastError
                  ? `<div class="settings-row"><div class="sync-alert error" style="width: 100%;">${escapeHtml(sync.lastError)}</div></div>`
                  : ''
              }

              ${
                pendingReqs.length > 0
                  ? `
                <div class="settings-row">
                  <div style="width: 100%; display: flex; flex-direction: column; gap: 8px;">
                    ${pendingReqs
                      .map(
                        (req) => `
                      <div class="sync-pending-card">
                        <div class="sync-pending-title">Incoming Pairing Request: ${escapeHtml(req.clientDeviceName)}</div>
                        <div class="sync-pending-meta tabular">Platform: ${escapeHtml(req.clientPlatform)} · LAN IP: ${escapeHtml(req.remoteIp)} · Device ID: ${escapeHtml(req.clientDeviceId)}</div>
                        <div class="sync-pending-actions">
                          <button type="button" class="btn btn-secondary" data-reject-pair="${escapeHtml(req.requestId)}">Reject</button>
                          <button type="button" class="btn btn-primary" data-approve-pair="${escapeHtml(req.requestId)}">Authorize Device</button>
                        </div>
                      </div>
                    `
                      )
                      .join('')}
                  </div>
                </div>
              `
                  : ''
              }

              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-label">LAN Server &amp; Discovery</div>
                  <div class="settings-hint tabular">
                    Address: <strong>${escapeHtml(srv.host)}:${srv.port}</strong> · Local Server: ${srv.running ? 'Listening (LAN only)' : 'Inactive'} · mDNS: ${srv.mdnsActive ? 'Broadcasting' : 'Manual IP ready'}
                  </div>
                </div>
                <div class="settings-control">
                  <button id="btn-pair-device" type="button" class="btn btn-primary" style="padding: 5px 11px; font-size: 12px;">Pair New Device</button>
                  <button id="btn-manual-sync" type="button" class="btn btn-secondary" style="padding: 5px 11px; font-size: 12px;" ${canSyncNow ? '' : 'disabled'}>Sync Now</button>
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-label">Automatic Background Sync</div>
                  <div class="settings-hint">Keep this Linux LAN server listening so your paired Android phone syncs automatically in the background (every 15 min) without opening the phone app</div>
                </div>
                <div class="settings-control">
                  <input id="pref-auto-sync" type="checkbox" ${sync.autoSyncEnabled !== false ? 'checked' : ''} />
                </div>
              </div>

              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-label">Device Name &amp; ID</div>
                  <div class="settings-hint tabular">ID: ${escapeHtml(sync.deviceId)} · Tracked: ${sync.trackedEntities} · Tombstones: ${sync.tombstoneCount} · Seq #${sync.latestChangeSeq}</div>
                </div>
                <div class="settings-control">
                  <input id="pref-device-name" class="search-input" style="width: 170px; padding: 5px 8px; font-size: 12.5px;" type="text" value="${escapeHtml(sync.deviceName || 'Linux Desktop')}" aria-label="Device name" />
                  <button id="btn-save-device-name" type="button" class="btn btn-secondary" style="padding: 4px 9px; font-size: 11.5px;">Save</button>
                </div>
              </div>

              ${
                state.syncConflicts.length > 0
                  ? `<div class="settings-row"><div style="width: 100%;">${renderPersistedConflictsHtml(state.syncConflicts, { isMobile: false })}</div></div>`
                  : ''
              }

              <div class="settings-row">
                <div style="width: 100%; display: flex; flex-direction: column; gap: 6px;">
                  <div class="settings-label">Paired Devices (${activePeers.length})</div>
                  ${renderPeersListHtml(state.syncPeers, { isMobile: false })}
                </div>
              </div>

              <div class="settings-row">
                <div style="width: 100%; display: flex; flex-direction: column; gap: 6px;">
                  <div class="settings-label">Synchronization History</div>
                  ${renderSyncHistoryHtml(state.syncHistory)}
                </div>
              </div>

              <div class="settings-row">
                <div style="width: 100%; display: flex; flex-direction: column; gap: 6px;">
                  <div class="settings-label">Recoverable Pre-Sync Backups</div>
                  ${renderSyncBackupsHtml(state.syncBackups, { isMobile: false })}
                </div>
              </div>
            `;
          })()}
        </section>

        <div class="settings-section-title">System & Native Window Diagnostics</div>
        <div class="system-meta">
          <div class="system-meta-line"><strong>Display Server:</strong> ${escapeHtml(info.displayServer)} · <strong>Desktop:</strong> ${escapeHtml(info.desktopEnv)}</div>
          <div class="system-meta-line"><strong>Detected Monitors:</strong> <span class="tabular">${escapeHtml(monitorSummary)}</span></div>
          <div class="system-meta-line"><strong>ALT+TAB Exclusion:</strong> ${escapeHtml(info.altTabBehavior || 'Active')}</div>
          <div class="system-meta-line"><strong>Sidebar Native Positioning:</strong> ${escapeHtml(info.sidebarPositionStatus || 'Pending')}</div>
          <div class="system-meta-line tabular"><strong>SQLite DB:</strong> ${escapeHtml(info.dbPath)}</div>
        </div>
      </div>

      <div class="settings-footer">
        <div class="settings-footer-group">
          <button id="btn-reposition-sidebar" type="button" class="btn btn-secondary">Apply & Reposition Sidebar</button>
          <button id="btn-reset-sidebar" type="button" class="btn btn-secondary">Reset Sidebar Defaults</button>
        </div>
        <div class="settings-footer-group">
          <button id="btn-export" type="button" class="btn btn-secondary">Export Backup</button>
          <button id="btn-import" type="button" class="btn btn-secondary">Import Backup</button>
        </div>
      </div>
    </div>
  `;

  const savePrefPatch = async (patch, toastMsg = 'Preferences saved.') => {
    const scrollEl = mainEl.querySelector('#settings-scroll');
    const savedScrollTop = scrollEl ? scrollEl.scrollTop : 0;
    state.preferences = { ...state.preferences, ...patch };
    applyTheme();
    try {
      await api.updatePreferences(state.preferences);
      await refreshSystemInfo();
      render();
      const nextScrollEl = mainEl.querySelector('#settings-scroll');
      if (nextScrollEl) nextScrollEl.scrollTop = savedScrollTop;
      showToast(toastMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save preferences.');
    }
  };

  // Sidebar positioning & layout controls
  mainEl.querySelector('#btn-settings-toggle-sidebar')?.addEventListener('click', async () => {
    const nextVis = await api.toggleSidebarWindow();
    if (['hidden', 'collapsed', 'expanded'].includes(nextVis)) {
      state.sidebarVisibility = nextVis;
      syncSidebarToggleButtons();
    }
  });
  mainEl.querySelector('#pref-sidebar-enabled')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarEnabled: e.target.checked })
  );
  mainEl.querySelector('#pref-sidebar-monitor')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarMonitor: e.target.value }, 'Sidebar moved to selected monitor.')
  );
  mainEl.querySelector('#pref-sidebar-pos')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarPosition: e.target.value }, `Sidebar docked to ${e.target.value} edge.`)
  );
  mainEl.querySelector('#pref-sidebar-halign')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarHorizontalAlign: e.target.value })
  );
  mainEl.querySelector('#pref-sidebar-valign')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarVerticalAlign: e.target.value })
  );

  const edgeOffsetSlider = mainEl.querySelector('#pref-sidebar-edge-offset');
  edgeOffsetSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-edge-offset-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  edgeOffsetSlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarEdgeOffset: Number(e.target.value) })
  );

  const offsetSlider = mainEl.querySelector('#pref-sidebar-offset');
  offsetSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-offset-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  offsetSlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarVerticalOffset: Number(e.target.value) })
  );

  const widthSlider = mainEl.querySelector('#pref-sidebar-width');
  widthSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-width-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  widthSlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarWidth: Number(e.target.value) })
  );

  const collapsedSlider = mainEl.querySelector('#pref-sidebar-collapsed-width');
  collapsedSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-collapsed-width-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  collapsedSlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarCollapsedWidth: Number(e.target.value) })
  );

  const opSlider = mainEl.querySelector('#pref-sidebar-opacity');
  opSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-opacity-val');
    if (label) label.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  opSlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarOpacity: Number(e.target.value) })
  );

  // Auto-hide & interaction controls
  mainEl.querySelector('#pref-sidebar-hover')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarExpandOnHover: e.target.checked })
  );
  mainEl.querySelector('#pref-sidebar-autohide')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarAutoHide: e.target.checked })
  );

  const delaySlider = mainEl.querySelector('#pref-sidebar-delay');
  delaySlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-delay-val');
    if (label) label.textContent = `${e.target.value}ms`;
  });
  delaySlider?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarAutoHideDelayMs: Number(e.target.value) })
  );

  mainEl.querySelector('#pref-sidebar-pinned')?.addEventListener('change', (e) =>
    savePrefPatch({ sidebarPinned: e.target.checked })
  );

  // General settings controls
  mainEl.querySelector('#pref-theme')?.addEventListener('change', (e) =>
    savePrefPatch({ theme: e.target.value })
  );
  mainEl.querySelector('#pref-reset-day')?.addEventListener('change', (e) =>
    savePrefPatch({ weeklyResetDay: Number(e.target.value) })
  );
  mainEl.querySelector('#pref-autostart')?.addEventListener('change', (e) =>
    savePrefPatch({ launchAtLogin: e.target.checked })
  );
  mainEl.querySelector('#pref-start-min')?.addEventListener('change', (e) =>
    savePrefPatch({ startMinimized: e.target.checked })
  );
  mainEl.querySelector('#pref-ontop')?.addEventListener('change', (e) =>
    savePrefPatch({ defaultAlwaysOnTop: e.target.checked })
  );
  mainEl.querySelector('#pref-transparency')?.addEventListener('change', (e) =>
    savePrefPatch({ windowTransparency: e.target.checked })
  );
  mainEl.querySelector('#pref-notif')?.addEventListener('change', (e) =>
    savePrefPatch({ enableNotifications: e.target.checked })
  );
  mainEl.querySelector('#pref-notify-scheduled')?.addEventListener('change', (e) =>
    savePrefPatch({ notifyScheduledTasks: e.target.checked })
  );
  mainEl.querySelector('#pref-default-reminder-time')?.addEventListener('change', (e) =>
    savePrefPatch({ defaultReminderTime: e.target.value || '09:00' }, 'Default reminder time updated.')
  );

  mainEl.querySelector('#btn-test-notif')?.addEventListener('click', async () => {
    const due = await api.checkAndSendReminders(true);
    const count = Array.isArray(due) ? due.length : 0;
    showToast(
      count > 0
        ? `Sent reminder for ${count} due task${count === 1 ? '' : 's'}.`
        : 'All tasks scheduled for today are completed.'
    );
  });

  // Synchronization settings controls
  mainEl.querySelector('#btn-save-device-name')?.addEventListener('click', async () => {
    const input = mainEl.querySelector('#pref-device-name');
    const name = input ? input.value.trim() : '';
    if (!name) return;
    const scrollEl = mainEl.querySelector('#settings-scroll');
    const savedScrollTop = scrollEl ? scrollEl.scrollTop : 0;
    try {
      state.syncStatus = await api.updateDeviceName(name);
      render();
      const nextScrollEl = mainEl.querySelector('#settings-scroll');
      if (nextScrollEl) nextScrollEl.scrollTop = savedScrollTop;
      showToast('Device name saved.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save device name.');
    }
  });

  mainEl.querySelector('#pref-auto-sync')?.addEventListener('change', async (e) => {
    try {
      state.syncStatus = await api.setAutoSyncEnabled(e.target.checked);
      showToast(e.target.checked ? 'Automatic LAN sync enabled.' : 'Automatic LAN sync paused.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update auto-sync setting.');
    }
  });

  mainEl.querySelector('#btn-pair-device')?.addEventListener('click', () => {
    openPairingModal();
  });

  mainEl.querySelector('#btn-manual-sync')?.addEventListener('click', async () => {
    try {
      await api.triggerSyncNow();
      await refreshSystemInfo();
      render();
      showToast('Synchronization triggered over LAN.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Sync failed.');
    }
  });

  mainEl.querySelectorAll('[data-approve-pair]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.getAttribute('data-approve-pair');
      if (!requestId) return;
      try {
        await api.approvePairingRequest(requestId);
        await refreshSystemInfo();
        closePairingModal(false);
        render();
        showToast('Device authorized. Choose initial sync option on your phone.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Authorization failed.');
      }
    });
  });

  mainEl.querySelectorAll('[data-reject-pair]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.getAttribute('data-reject-pair');
      if (!requestId) return;
      try {
        await api.rejectPairingRequest(requestId);
        await refreshSystemInfo();
        render();
        showToast('Pairing request rejected.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to reject request.');
      }
    });
  });

  mainEl.querySelectorAll('[data-revoke-peer]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.getAttribute('data-revoke-peer');
      if (!peerId) return;
      try {
        await api.revokeSyncPeer(peerId);
        await refreshSystemInfo();
        render();
        showToast('Paired device access revoked.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to revoke device.');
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
        await refreshSystemInfo();
        render();
        showToast('Conflict resolved and saved.');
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
        await refreshData();
        await refreshSystemInfo();
        render();
        showToast('Pre-sync SQLite backup restored.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Backup restore failed.');
      }
    });
  });

  // Fixed footer actions
  mainEl.querySelector('#btn-reposition-sidebar')?.addEventListener('click', async () => {
    const scrollEl = mainEl.querySelector('#settings-scroll');
    const savedScrollTop = scrollEl ? scrollEl.scrollTop : 0;
    try {
      const status = await api.repositionSidebarWindow();
      await refreshSystemInfo();
      render();
      const nextScrollEl = mainEl.querySelector('#settings-scroll');
      if (nextScrollEl) nextScrollEl.scrollTop = savedScrollTop;
      showToast(status || 'Sidebar repositioned.');
    } catch (err) {
      await refreshSystemInfo();
      render();
      const nextScrollEl = mainEl.querySelector('#settings-scroll');
      if (nextScrollEl) nextScrollEl.scrollTop = savedScrollTop;
      showToast(err instanceof Error ? err.message : 'Repositioning failed.');
    }
  });

  mainEl.querySelector('#btn-reset-sidebar')?.addEventListener('click', () =>
    savePrefPatch(
      {
        sidebarEnabled: true,
        sidebarPosition: DEFAULT_PREFERENCES.sidebarPosition,
        sidebarHorizontalAlign: DEFAULT_PREFERENCES.sidebarHorizontalAlign,
        sidebarVerticalAlign: DEFAULT_PREFERENCES.sidebarVerticalAlign,
        sidebarMonitor: DEFAULT_PREFERENCES.sidebarMonitor,
        sidebarWidth: DEFAULT_PREFERENCES.sidebarWidth,
        sidebarCollapsedWidth: DEFAULT_PREFERENCES.sidebarCollapsedWidth,
        sidebarEdgeOffset: DEFAULT_PREFERENCES.sidebarEdgeOffset,
        sidebarVerticalOffset: DEFAULT_PREFERENCES.sidebarVerticalOffset,
        sidebarAutoHide: DEFAULT_PREFERENCES.sidebarAutoHide,
        sidebarAutoHideDelayMs: DEFAULT_PREFERENCES.sidebarAutoHideDelayMs,
        sidebarExpandOnHover: DEFAULT_PREFERENCES.sidebarExpandOnHover,
        sidebarPinned: DEFAULT_PREFERENCES.sidebarPinned,
        sidebarOpacity: DEFAULT_PREFERENCES.sidebarOpacity,
      },
      'Sidebar settings reset to defaults.'
    )
  );

  mainEl.querySelector('#btn-export')?.addEventListener('click', async () => {
    const backup = await api.exportBackup();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smart-sticky-notes-backup.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Backup exported.');
  });

  mainEl.querySelector('#btn-import')?.addEventListener('click', () => {
    importInput.click();
  });
}

function render() {
  const prevSettingsScroll = mainEl.querySelector('#settings-scroll');
  const savedSettingsScrollTop =
    state.activeTab === 'settings' && prevSettingsScroll ? prevSettingsScroll.scrollTop : null;

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === state.activeTab);
  });

  mainEl.classList.toggle('settings-mode', state.activeTab === 'settings');

  if (state.activeTab === 'notes') renderNotesTab();
  else if (state.activeTab === 'history') renderHistoryTab();
  else if (state.activeTab === 'archive') renderArchiveTab();
  else {
    renderSettingsTab();
    if (savedSettingsScrollTop !== null) {
      const nextScroll = mainEl.querySelector('#settings-scroll');
      if (nextScroll) nextScroll.scrollTop = savedSettingsScrollTop;
    }
  }
}

async function refreshData() {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...state.preferences, ...(data.preferences || {}) };
  if (state.activeTab === 'settings') {
    await refreshSystemInfo();
  }
  applyTheme();
  render();
}

// Modal handling
function openCreateModal(kind) {
  state.modalKind = kind;
  state.modalRecurrence = 'daily';
  state.modalColor = kind === 'checklist' ? 'butter' : 'paper';
  document.getElementById('input-title').value = '';
  document.getElementById('input-tasks').value = '';
  document.getElementById('input-content').value = '';
  document.getElementById('input-pinned').checked = false;
  document.getElementById('input-ontop').checked = Boolean(state.preferences.defaultAlwaysOnTop);
  syncModalUi();
  createModal.classList.remove('hidden');
  document.getElementById('input-title').focus();
}

function closeCreateModal() {
  createModal.classList.add('hidden');
}

function syncModalUi() {
  const isChecklist = state.modalKind === 'checklist';
  const recMeta = {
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
  const activeRecMeta = recMeta[state.modalRecurrence] || recMeta.daily;

  document.getElementById('modal-title').textContent = isChecklist
    ? activeRecMeta.title
    : 'New Sticky Note';
  document.getElementById('input-title').placeholder = isChecklist
    ? activeRecMeta.placeholder
    : 'e.g., Scratchpad';
  const hintEl = document.getElementById('recurrence-hint');
  if (hintEl) hintEl.textContent = activeRecMeta.hint;

  document.getElementById('recurrence-field').style.display = isChecklist ? 'flex' : 'none';
  document.getElementById('tasks-field').style.display = isChecklist ? 'flex' : 'none';
  document.getElementById('content-field').style.display = isChecklist ? 'none' : 'flex';

  document.querySelectorAll('#kind-switch .seg-opt').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-kind') === state.modalKind);
  });
  document.querySelectorAll('#recurrence-switch .seg-opt').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-rec') === state.modalRecurrence);
  });
  document.querySelectorAll('#modal-swatches .swatch').forEach((s) => {
    s.classList.toggle('selected', s.getAttribute('data-color') === state.modalColor);
  });
}

// Wire static controls
document.getElementById('btn-undo')?.addEventListener('click', performUndo);
document.getElementById('btn-redo')?.addEventListener('click', performRedo);
document.getElementById('btn-new-note').addEventListener('click', () => openCreateModal('text'));
document.getElementById('btn-new-checklist').addEventListener('click', () => openCreateModal('checklist'));
document.getElementById('modal-close').addEventListener('click', closeCreateModal);
document.getElementById('modal-cancel').addEventListener('click', closeCreateModal);
createModal.addEventListener('click', (e) => {
  if (e.target === createModal) closeCreateModal();
});

document.querySelectorAll('#kind-switch .seg-opt').forEach((b) => {
  b.addEventListener('click', () => {
    state.modalKind = b.getAttribute('data-kind');
    syncModalUi();
  });
});

document.querySelectorAll('#recurrence-switch .seg-opt').forEach((b) => {
  b.addEventListener('click', () => {
    state.modalRecurrence = b.getAttribute('data-rec');
    syncModalUi();
  });
});

document.querySelectorAll('#modal-swatches .swatch').forEach((s) => {
  s.addEventListener('click', () => {
    state.modalColor = s.getAttribute('data-color');
    syncModalUi();
  });
});

createForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('input-title').value.trim();
  if (!title) return;
  const tasksRaw = document.getElementById('input-tasks').value;
  const initialTasks = tasksRaw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  await api.createNote(
    {
      title,
      kind: state.modalKind,
      content: state.modalKind === 'text' ? document.getElementById('input-content').value : '',
      recurrence:
        state.modalKind === 'checklist'
          ? state.modalRecurrence === 'none'
            ? null
            : state.modalRecurrence
          : null,
      color: state.modalColor,
      pinned: document.getElementById('input-pinned').checked,
      alwaysOnTop: document.getElementById('input-ontop').checked,
      initialTasks: state.modalKind === 'checklist' ? initialTasks : [],
    },
    true
  );

  closeCreateModal();
  await refreshData();
  await refreshHistoryStatus();
  showToast(`Opened "${title}" on desktop.`);
});

// Global Undo/Redo keyboard shortcuts for Manager window (never hijacks active text inputs/modals)
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (!createModal.classList.contains('hidden')) return;

  const active = document.activeElement;
  if (
    active &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' ||
      active.isContentEditable)
  ) {
    return;
  }

  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    e.preventDefault();
    performUndo();
  } else if ((key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)) {
    e.preventDefault();
    performRedo();
  }
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    state.activeTab = btn.getAttribute('data-tab');
    if (state.activeTab === 'settings') {
      await refreshSystemInfo();
    }
    render();
  });
});

document.getElementById('btn-toggle-sidebar')?.addEventListener('click', async () => {
  const nextVis = await api.toggleSidebarWindow();
  if (['hidden', 'collapsed', 'expanded'].includes(nextVis)) {
    state.sidebarVisibility = nextVis;
    syncSidebarToggleButtons();
  }
});

document.getElementById('btn-show-all').addEventListener('click', async () => {
  await api.showAllNoteWindows();
  await refreshData();
  showToast('Showing all sticky notes on desktop.');
});

document.getElementById('btn-hide-all').addEventListener('click', async () => {
  await api.hideAllNoteWindows();
  await refreshData();
  showToast('Hidden all floating notes.');
});

importInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!Array.isArray(parsed.notes) || !Array.isArray(parsed.tasks)) {
      throw new Error('Invalid backup format.');
    }
    await api.importBackup(parsed);
    await refreshData();
    await refreshHistoryStatus();
    showToast('Backup restored successfully.');
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to import backup.');
  } finally {
    importInput.value = '';
  }
});

// ============================================================================
// Linux LAN Pairing Modal (QR Code + 6-Digit Temporary Code + Approval)
// ============================================================================
const pairModal = document.getElementById('pair-modal');
const pairModalBody = document.getElementById('pair-modal-body');
let activePairSession = null;

function renderPairingModalBody() {
  if (!pairModalBody) return;
  const pendingReqs = state.syncServerInfo?.pendingRequests || [];

  if (!activePairSession) {
    pairModalBody.innerHTML = `<div class="sync-wizard-loading"><div class="sync-wizard-step-title">Starting temporary LAN pairing session...</div></div>`;
    return;
  }

  pairModalBody.innerHTML = `
    <div class="sync-muted-note">
      On your Android phone, open <strong>Settings → Synchronization → Pair Computer</strong>, scan or paste the QR payload, or enter the LAN address and 6-digit code below.
    </div>

    <div class="sync-qr-panel">
      <div id="pair-qr-mount" class="sync-qr-frame"></div>
      <div class="sync-code-display" aria-label="6-digit pairing code">${escapeHtml(activePairSession.pairingCode)}</div>
      <div class="sync-endpoint-chip">${escapeHtml(activePairSession.host)}:${activePairSession.port}</div>
      <div class="sync-muted-note">Expires at ${escapeHtml(formatSyncTimestamp(activePairSession.expiresAt))} · Single-use · LAN only</div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; justify-content: center;">
        <button id="btn-copy-qr-payload" type="button" class="btn btn-secondary" style="font-size: 12px;">Copy QR Payload</button>
        <button id="btn-regen-pair-code" type="button" class="btn btn-secondary" style="font-size: 12px;">Regenerate Code</button>
      </div>
    </div>

    ${
      pendingReqs.length > 0
        ? pendingReqs
            .map(
              (req) => `
          <div class="sync-pending-card">
            <div class="sync-pending-title">Authorization Requested: ${escapeHtml(req.clientDeviceName)}</div>
            <div class="sync-pending-meta tabular">${escapeHtml(req.clientPlatform)} · ${escapeHtml(req.remoteIp)}</div>
            <div class="sync-pending-actions">
              <button type="button" class="btn btn-secondary" data-modal-reject="${escapeHtml(req.requestId)}">Reject</button>
              <button type="button" class="btn btn-primary" data-modal-approve="${escapeHtml(req.requestId)}">Authorize Device</button>
            </div>
          </div>
        `
            )
            .join('')
        : `<div class="sync-alert info">Waiting for your phone to connect over local Wi-Fi/LAN...</div>`
    }

    <div class="modal-foot">
      <button id="btn-pair-modal-cancel" type="button" class="btn btn-ghost">Close &amp; Cancel Session</button>
    </div>
  `;

  mountSafeQrSvg(pairModalBody.querySelector('#pair-qr-mount'), activePairSession.qrSvg);

  pairModalBody.querySelector('#btn-copy-qr-payload')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(activePairSession.qrPayload || '');
      showToast('Pairing QR payload copied.');
    } catch {
      showToast(`Code: ${activePairSession.pairingCode} · ${activePairSession.host}:${activePairSession.port}`);
    }
  });

  pairModalBody.querySelector('#btn-regen-pair-code')?.addEventListener('click', () => {
    openPairingModal();
  });

  pairModalBody.querySelector('#btn-pair-modal-cancel')?.addEventListener('click', () => {
    closePairingModal(true);
  });

  pairModalBody.querySelectorAll('[data-modal-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.getAttribute('data-modal-approve');
      if (!requestId) return;
      try {
        await api.approvePairingRequest(requestId);
        await refreshSystemInfo();
        closePairingModal(false);
        render();
        showToast('Device authorized! Choose your initial sync option on the phone.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Authorization failed.');
      }
    });
  });

  pairModalBody.querySelectorAll('[data-modal-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const requestId = btn.getAttribute('data-modal-reject');
      if (!requestId) return;
      try {
        await api.rejectPairingRequest(requestId);
        await refreshSystemInfo();
        renderPairingModalBody();
        showToast('Pairing request rejected.');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Reject failed.');
      }
    });
  });
}

async function openPairingModal() {
  if (!pairModal) return;
  activePairSession = null;
  pairModal.classList.remove('hidden');
  renderPairingModalBody();
  try {
    activePairSession = await api.startPairingSession();
    await refreshSystemInfo();
    renderPairingModalBody();
  } catch (err) {
    if (pairModalBody) {
      pairModalBody.innerHTML = `
        <div class="sync-alert error">${escapeHtml(err instanceof Error ? err.message : 'Failed to start pairing session.')}</div>
        <div class="modal-foot"><button id="btn-pair-err-close" type="button" class="btn btn-secondary">Close</button></div>
      `;
      pairModalBody.querySelector('#btn-pair-err-close')?.addEventListener('click', () => closePairingModal(false));
    }
  }
}

async function closePairingModal(cancelBackend = true) {
  pairModal?.classList.add('hidden');
  activePairSession = null;
  if (cancelBackend) {
    try {
      await api.cancelPairingSession();
    } catch {
      // Ignore if already completed
    }
  }
}

document.getElementById('pair-modal-close')?.addEventListener('click', () => closePairingModal(true));
pairModal?.addEventListener('click', (e) => {
  if (e.target === pairModal) closePairingModal(true);
});

// Initialize Manager window
(async function init() {
  await refreshSystemInfo();
  const initialVis = await api.getSidebarVisibility();
  if (['hidden', 'collapsed', 'expanded'].includes(initialVis)) {
    state.sidebarVisibility = initialVis;
  }
  syncSidebarToggleButtons();
  await refreshData();
  await refreshHistoryStatus();
  await onAppEvent('notes-changed', refreshData);
  await onAppEvent('preferences-changed', refreshData);
  await onAppEvent('history-changed', (status) => {
    if (status && typeof status === 'object') {
      state.historyStatus = status;
      syncHistoryButtons();
    } else {
      refreshHistoryStatus();
    }
  });
  await onAppEvent('sidebar-state-changed', (payload) => {
    const nextVis = typeof payload === 'object' && payload ? payload.visibility : null;
    if (['hidden', 'collapsed', 'expanded'].includes(nextVis)) {
      state.sidebarVisibility = nextVis;
      syncSidebarToggleButtons();
    }
  });
  await onAppEvent('sync-state-changed', async () => {
    await refreshSystemInfo();
    if (state.activeTab === 'settings') render();
    if (pairModal && !pairModal.classList.contains('hidden')) {
      renderPairingModalBody();
    }
  });
  await onAppEvent('sync-pairing-request', async (req) => {
    await refreshSystemInfo();
    showToast(`Pairing request from ${req?.clientDeviceName || 'Android device'}.`);
    if (pairModal && !pairModal.classList.contains('hidden')) {
      renderPairingModalBody();
    } else if (state.activeTab === 'settings') {
      render();
    }
  });
  await onAppEvent('sync-pairing-updated', async () => {
    await refreshSystemInfo();
    if (state.activeTab === 'settings') render();
    if (pairModal && !pairModal.classList.contains('hidden')) {
      renderPairingModalBody();
    }
  });
  await onAppEvent('navigate-manager-tab', async (tab) => {
    if (['notes', 'history', 'archive', 'settings'].includes(tab)) {
      state.activeTab = tab;
      if (tab === 'settings') {
        await refreshSystemInfo();
      }
      render();
    }
  });

  // Re-evaluate local recurrence period keys automatically across midnight
  let lastLocalDay = new Date().toDateString();
  setInterval(() => {
    const today = new Date().toDateString();
    if (today !== lastLocalDay) {
      lastLocalDay = today;
      render();
    }
  }, 30_000);
})();

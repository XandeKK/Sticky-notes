import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import {
  getPeriodKey,
  getRecentPeriods,
  getResetCountdown,
  WEEKDAY_NAMES,
} from './recurrence.js';

const initialTabParam = new URLSearchParams(window.location.search).get('tab');

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  systemInfo: null,
  activeTab: ['notes', 'history', 'archive', 'settings'].includes(initialTabParam)
    ? initialTabParam
    : 'notes',
  searchQuery: '',
  categoryFilter: 'all', // all | daily | weekly | monthly | text
  historyRecurrence: 'daily',
  modalKind: 'checklist',
  modalRecurrence: 'daily',
  modalColor: 'butter',
};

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

function getCompletedSet(note) {
  if (note.kind !== 'checklist' || !note.recurrence) return new Set();
  const key = getPeriodKey(note.recurrence, new Date(), state.preferences.weeklyResetDay);
  const set = new Set();
  for (const c of state.completions) {
    if (c.noteId === note.id && c.periodKey === key) set.add(c.taskId);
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
              const doneSet = isChecklist ? getCompletedSet(note) : new Set();
              const done = noteTasks.filter((t) => doneSet.has(t.id)).length;
              const total = noteTasks.length;
              const pct = total > 0 ? Math.round((done / total) * 100) : 0;

              const recLabel = isChecklist
                ? `${note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)} · ${done}/${total} done`
                : 'Plain note';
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
                <div class="note-row-meta">${note.kind === 'checklist' ? `${escapeHtml(note.recurrence)} checklist` : 'Plain note'} · Archived</div>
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

function renderSettingsTab() {
  const p = state.preferences;
  const info = state.systemInfo || {
    displayServer: 'Detecting...',
    desktopEnv: 'Linux',
    dbPath: '~/.local/share/smart-sticky-notes/notes.db',
  };

  mainEl.innerHTML = `
    <section class="settings-group">
      <div class="settings-row">
        <div>
          <div class="settings-label">Theme</div>
          <div class="settings-hint">Applied across the manager and all floating sticky notes</div>
        </div>
        <select id="pref-theme" class="filter-select">
          <option value="light" ${p.theme === 'light' ? 'selected' : ''}>Light</option>
          <option value="dark" ${p.theme === 'dark' ? 'selected' : ''}>Dark</option>
        </select>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Weekly Reset Day</div>
          <div class="settings-hint">Weekly checklists begin a new local period on this day</div>
        </div>
        <select id="pref-reset-day" class="filter-select">
          ${WEEKDAY_NAMES.map(
            (name, idx) =>
              `<option value="${idx}" ${Number(p.weeklyResetDay) === idx ? 'selected' : ''}>${name}</option>`
          ).join('')}
        </select>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Launch at System Startup</div>
          <div class="settings-hint">Registers an XDG autostart desktop entry on Linux</div>
        </div>
        <input id="pref-autostart" type="checkbox" ${p.launchAtLogin ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Start Minimized to System Tray</div>
          <div class="settings-hint">Keeps floating notes visible while hiding the manager window</div>
        </div>
        <input id="pref-start-min" type="checkbox" ${p.startMinimized ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Default Always on Top</div>
          <div class="settings-hint">New floating sticky notes stay above other desktop windows</div>
        </div>
        <input id="pref-ontop" type="checkbox" ${p.defaultAlwaysOnTop ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Window Transparency</div>
          <div class="settings-hint">Enables compositor translucency on GNOME / KDE Plasma</div>
        </div>
        <input id="pref-transparency" type="checkbox" ${p.windowTransparency ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Daily Incomplete Task Notifications</div>
          <div class="settings-hint">Send native Linux desktop notifications for pending daily tasks</div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <button id="btn-test-notif" type="button" class="btn btn-secondary" style="padding: 4px 8px; font-size: 11.5px;">Check Now</button>
          <input id="pref-notif" type="checkbox" ${p.enableNotifications ? 'checked' : ''} />
        </div>
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-row">
        <div>
          <div class="settings-label">Desktop Edge Sidebar</div>
          <div class="settings-hint">Discreet quick-access launcher attached to the screen edge</div>
        </div>
        <input id="pref-sidebar-enabled" type="checkbox" ${p.sidebarEnabled ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Sidebar Screen Edge</div>
          <div class="settings-hint">Attach to the right or left border of your Linux desktop</div>
        </div>
        <select id="pref-sidebar-pos" class="filter-select">
          <option value="right" ${p.sidebarPosition !== 'left' ? 'selected' : ''}>Right edge</option>
          <option value="left" ${p.sidebarPosition === 'left' ? 'selected' : ''}>Left edge</option>
        </select>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Expanded Sidebar Width</div>
          <div class="settings-hint">Width of the quick-access panel when expanded</div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <input id="pref-sidebar-width" type="range" min="220" max="380" step="10" value="${Number(p.sidebarWidth || 280)}" style="width: 96px;" />
          <span id="pref-sidebar-width-val" class="tabular" style="font-size: 11.5px; min-width: 38px; text-align: right;">${Number(p.sidebarWidth || 280)}px</span>
        </div>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Vertical Offset</div>
          <div class="settings-hint">0px centers vertically; negative moves up, positive moves down</div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <input id="pref-sidebar-offset" type="range" min="-280" max="280" step="20" value="${Number(p.sidebarVerticalOffset || 0)}" style="width: 96px;" />
          <span id="pref-sidebar-offset-val" class="tabular" style="font-size: 11.5px; min-width: 44px; text-align: right;">${Number(p.sidebarVerticalOffset || 0)}px</span>
        </div>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Expand on Hover</div>
          <div class="settings-hint">Smoothly open the launcher when moving the cursor over the edge rail</div>
        </div>
        <input id="pref-sidebar-hover" type="checkbox" ${p.sidebarExpandOnHover ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Auto-Hide After Mouse Leaves</div>
          <div class="settings-hint">Collapse back to the narrow edge rail after a short delay</div>
        </div>
        <input id="pref-sidebar-autohide" type="checkbox" ${p.sidebarAutoHide ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Pin Sidebar Expanded</div>
          <div class="settings-hint">Keep the launcher panel open without auto-collapsing</div>
        </div>
        <input id="pref-sidebar-pinned" type="checkbox" ${p.sidebarPinned ? 'checked' : ''} />
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Sidebar Opacity</div>
          <div class="settings-hint">Adjust translucency of the desktop edge launcher</div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <input id="pref-sidebar-opacity" type="range" min="0.65" max="1" step="0.03" value="${Number(p.sidebarOpacity ?? 0.94)}" style="width: 96px;" />
          <span id="pref-sidebar-opacity-val" class="tabular" style="font-size: 11.5px; min-width: 36px; text-align: right;">${Math.round(Number(p.sidebarOpacity ?? 0.94) * 100)}%</span>
        </div>
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-row">
        <div>
          <div class="settings-label">Global New Note Shortcut</div>
          <div class="settings-hint">Spawns a floating note anywhere on your Linux desktop</div>
        </div>
        <span class="tabular" style="font-size: 12px; color: var(--text-secondary);">Ctrl+Alt+N</span>
      </div>
      <div class="settings-row">
        <div>
          <div class="settings-label">Local Backup (JSON)</div>
          <div class="settings-hint">Export or restore notes, tasks, and full completion history</div>
        </div>
        <div style="display: flex; gap: 6px;">
          <button id="btn-export" type="button" class="btn btn-secondary">Export</button>
          <button id="btn-import" type="button" class="btn btn-secondary">Import</button>
        </div>
      </div>
    </section>

    <div class="system-meta">
      <div><strong>Display Server:</strong> ${escapeHtml(info.displayServer)} · <strong>Desktop:</strong> ${escapeHtml(info.desktopEnv)}</div>
      <div><strong>ALT+TAB Exclusion:</strong> ${escapeHtml(info.altTabBehavior || 'X11 EWMH UTILITY/DOCK + SKIP_TASKBAR + SKIP_PAGER')}</div>
      <div class="tabular" style="word-break: break-all;"><strong>SQLite DB:</strong> ${escapeHtml(info.dbPath)}</div>
    </div>
  `;

  const savePrefPatch = async (patch) => {
    state.preferences = { ...state.preferences, ...patch };
    applyTheme();
    await api.updatePreferences(state.preferences);
    render();
    showToast('Preferences saved.');
  };

  mainEl.querySelector('#pref-theme')?.addEventListener('change', (e) => savePrefPatch({ theme: e.target.value }));
  mainEl.querySelector('#pref-reset-day')?.addEventListener('change', (e) => savePrefPatch({ weeklyResetDay: Number(e.target.value) }));
  mainEl.querySelector('#pref-autostart')?.addEventListener('change', (e) => savePrefPatch({ launchAtLogin: e.target.checked }));
  mainEl.querySelector('#pref-start-min')?.addEventListener('change', (e) => savePrefPatch({ startMinimized: e.target.checked }));
  mainEl.querySelector('#pref-ontop')?.addEventListener('change', (e) => savePrefPatch({ defaultAlwaysOnTop: e.target.checked }));
  mainEl.querySelector('#pref-transparency')?.addEventListener('change', (e) => savePrefPatch({ windowTransparency: e.target.checked }));
  mainEl.querySelector('#pref-notif')?.addEventListener('change', (e) => savePrefPatch({ enableNotifications: e.target.checked }));

  mainEl.querySelector('#pref-sidebar-enabled')?.addEventListener('change', (e) => savePrefPatch({ sidebarEnabled: e.target.checked }));
  mainEl.querySelector('#pref-sidebar-pos')?.addEventListener('change', (e) => savePrefPatch({ sidebarPosition: e.target.value }));
  mainEl.querySelector('#pref-sidebar-hover')?.addEventListener('change', (e) => savePrefPatch({ sidebarExpandOnHover: e.target.checked }));
  mainEl.querySelector('#pref-sidebar-autohide')?.addEventListener('change', (e) => savePrefPatch({ sidebarAutoHide: e.target.checked }));
  mainEl.querySelector('#pref-sidebar-pinned')?.addEventListener('change', (e) => savePrefPatch({ sidebarPinned: e.target.checked }));

  const widthSlider = mainEl.querySelector('#pref-sidebar-width');
  widthSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-width-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  widthSlider?.addEventListener('change', (e) => savePrefPatch({ sidebarWidth: Number(e.target.value) }));

  const offsetSlider = mainEl.querySelector('#pref-sidebar-offset');
  offsetSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-offset-val');
    if (label) label.textContent = `${e.target.value}px`;
  });
  offsetSlider?.addEventListener('change', (e) => savePrefPatch({ sidebarVerticalOffset: Number(e.target.value) }));

  const opSlider = mainEl.querySelector('#pref-sidebar-opacity');
  opSlider?.addEventListener('input', (e) => {
    const label = mainEl.querySelector('#pref-sidebar-opacity-val');
    if (label) label.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  opSlider?.addEventListener('change', (e) => savePrefPatch({ sidebarOpacity: Number(e.target.value) }));

  mainEl.querySelector('#btn-test-notif')?.addEventListener('click', async () => {
    const pending = await api.sendDailyReminder();
    showToast(pending > 0 ? `${pending} daily task(s) still pending.` : 'All daily tasks completed.');
  });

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
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === state.activeTab);
  });

  if (state.activeTab === 'notes') renderNotesTab();
  else if (state.activeTab === 'history') renderHistoryTab();
  else if (state.activeTab === 'archive') renderArchiveTab();
  else renderSettingsTab();
}

async function refreshData() {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...state.preferences, ...(data.preferences || {}) };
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
  document.getElementById('modal-title').textContent = isChecklist
    ? 'New Recurring Checklist'
    : 'New Sticky Note';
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
      recurrence: state.modalKind === 'checklist' ? state.modalRecurrence : null,
      color: state.modalColor,
      pinned: document.getElementById('input-pinned').checked,
      alwaysOnTop: document.getElementById('input-ontop').checked,
      initialTasks: state.modalKind === 'checklist' ? initialTasks : [],
    },
    true
  );

  closeCreateModal();
  await refreshData();
  showToast(`Opened "${title}" on desktop.`);
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeTab = btn.getAttribute('data-tab');
    render();
  });
});

document.getElementById('btn-toggle-sidebar')?.addEventListener('click', async () => {
  await api.toggleSidebarWindow();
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
    showToast('Backup restored successfully.');
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to import backup.');
  } finally {
    importInput.value = '';
  }
});

// Initialize Manager window
(async function init() {
  state.systemInfo = await api.getSystemInfo();
  await refreshData();
  await onAppEvent('notes-changed', refreshData);
  await onAppEvent('preferences-changed', refreshData);
  await onAppEvent('navigate-manager-tab', (tab) => {
    if (['notes', 'history', 'archive', 'settings'].includes(tab)) {
      state.activeTab = tab;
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

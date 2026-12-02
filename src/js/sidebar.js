import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import { getPeriodKey } from './recurrence.js';

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  expanded: false,
  activeFilter: 'all', // all | daily | weekly | monthly
};

const shellEl = document.getElementById('sidebar-shell');
const railChevron = document.getElementById('rail-chevron');
const notesContainer = document.getElementById('sidebar-notes');
const pinBtn = document.getElementById('btn-sidebar-pin');

let collapseTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

function computeCadenceStats(rec) {
  const list = state.notes.filter(
    (n) => !n.archived && n.kind === 'checklist' && n.recurrence === rec
  );
  let done = 0;
  let total = 0;
  for (const n of list) {
    const nTasks = state.tasks.filter((t) => t.noteId === n.id);
    const doneSet = getCompletedSet(n);
    total += nTasks.length;
    done += nTasks.filter((t) => doneSet.has(t.id)).length;
  }
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return { done, total, pct };
}

function applyAppearance() {
  const p = state.preferences;
  document.documentElement.setAttribute('data-theme', p.theme === 'dark' ? 'dark' : 'light');

  const side = p.sidebarPosition === 'left' ? 'left' : 'right';
  shellEl.setAttribute('data-side', side);

  // Flip rail chevron direction to point inward toward the screen center
  railChevron.innerHTML =
    side === 'left'
      ? '<path d="m9 18 6-6-6-6" />'
      : '<path d="m15 18-6-6 6-6" />';

  const opacity = p.windowTransparency ? Number(p.sidebarOpacity ?? 0.94) : 1;
  shellEl.style.opacity = String(Math.max(0.65, Math.min(1, opacity)));

  const shouldBeExpanded = state.expanded || p.sidebarPinned || !p.sidebarAutoHide;
  shellEl.classList.toggle('expanded', shouldBeExpanded);
  shellEl.classList.toggle('collapsed', !shouldBeExpanded);
  pinBtn.classList.toggle('active', Boolean(p.sidebarPinned));
  pinBtn.title = p.sidebarPinned ? 'Unpin sidebar (allow auto-collapse)' : 'Pin sidebar expanded';
}

function renderSidebarContent() {
  const daily = computeCadenceStats('daily');
  const weekly = computeCadenceStats('weekly');
  const monthly = computeCadenceStats('monthly');

  // Update collapsed rail & expanded strip progress indicators
  document.getElementById('rail-bar-daily').style.width = `${daily.pct}%`;
  document.getElementById('rail-bar-weekly').style.width = `${weekly.pct}%`;
  document.getElementById('rail-bar-monthly').style.width = `${monthly.pct}%`;

  document.getElementById('count-daily').textContent = `${daily.done}/${daily.total}`;
  document.getElementById('bar-daily').style.width = `${daily.pct}%`;
  document.getElementById('count-weekly').textContent = `${weekly.done}/${weekly.total}`;
  document.getElementById('bar-weekly').style.width = `${weekly.pct}%`;
  document.getElementById('count-monthly').textContent = `${monthly.done}/${monthly.total}`;
  document.getElementById('bar-monthly').style.width = `${monthly.pct}%`;

  document.querySelectorAll('.cadence-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-filter') === state.activeFilter);
  });

  const activeNotes = state.notes
    .filter((n) => !n.archived)
    .filter((n) => {
      if (state.activeFilter === 'all') return true;
      return n.kind === 'checklist' && n.recurrence === state.activeFilter;
    });

  const headerRow =
    state.activeFilter === 'all'
      ? `<div class="sidebar-section-label"><span>All Notes (${activeNotes.length})</span></div>`
      : `<div class="sidebar-section-label">
           <span>${escapeHtml(state.activeFilter.charAt(0).toUpperCase() + state.activeFilter.slice(1))} Checklists (${activeNotes.length})</span>
           <button type="button" class="sidebar-clear-filter" id="btn-clear-filter">Show all</button>
         </div>`;

  if (activeNotes.length === 0) {
    notesContainer.innerHTML =
      headerRow +
      `<div class="sidebar-empty">No ${
        state.activeFilter === 'all' ? 'notes' : `${escapeHtml(state.activeFilter)} checklists`
      } yet.</div>`;
  } else {
    const itemsHtml = activeNotes
      .map((note) => {
        const isChecklist = note.kind === 'checklist';
        let meta = 'Plain note';
        if (isChecklist) {
          const nTasks = state.tasks.filter((t) => t.noteId === note.id);
          const doneSet = getCompletedSet(note);
          const done = nTasks.filter((t) => doneSet.has(t.id)).length;
          const label = note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1);
          meta = `${label} · ${done}/${nTasks.length}`;
        }
        const status = note.isHidden ? 'Hidden' : 'Open';
        return `
          <button type="button" class="sidebar-note-item" data-launch-note="${escapeHtml(note.id)}" title="${note.isHidden ? 'Open floating note' : 'Focus open note'}">
            <span class="sidebar-swatch" data-color="${escapeHtml(note.color)}"></span>
            <span class="sidebar-note-body">
              <div class="sidebar-note-title">${escapeHtml(note.title)}</div>
              <div class="sidebar-note-meta">${escapeHtml(meta)} · ${status}</div>
            </span>
          </button>
        `;
      })
      .join('');
    notesContainer.innerHTML = headerRow + itemsHtml;
  }

  notesContainer.querySelector('#btn-clear-filter')?.addEventListener('click', () => {
    state.activeFilter = 'all';
    renderSidebarContent();
  });

  notesContainer.querySelectorAll('[data-launch-note]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-launch-note');
      // Opens the note or focuses its existing native desktop window (never duplicates)
      await api.openNoteWindow(id);
    });
  });
}

async function expandSidebar() {
  clearTimeout(collapseTimer);
  if (state.expanded) return;
  state.expanded = true;
  applyAppearance();
  await api.setSidebarExpanded(true);
}

async function collapseSidebar() {
  clearTimeout(collapseTimer);
  if (state.preferences.sidebarPinned || !state.preferences.sidebarAutoHide) return;
  if (!state.expanded) return;
  state.expanded = false;
  applyAppearance();
  await api.setSidebarExpanded(false);
}

function scheduleAutoCollapse() {
  if (state.preferences.sidebarPinned || !state.preferences.sidebarAutoHide) return;
  clearTimeout(collapseTimer);
  collapseTimer = setTimeout(() => {
    collapseSidebar();
  }, 320);
}

async function refreshData() {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...DEFAULT_PREFERENCES, ...(data.preferences || {}) };
  if (state.preferences.sidebarPinned || !state.preferences.sidebarAutoHide) {
    state.expanded = true;
  }
  applyAppearance();
  renderSidebarContent();
}

// Event-driven hover & leave behavior (zero polling!)
shellEl.addEventListener('mouseenter', () => {
  clearTimeout(collapseTimer);
  if (state.preferences.sidebarExpandOnHover) {
    expandSidebar();
  }
});

shellEl.addEventListener('mouseleave', () => {
  scheduleAutoCollapse();
});

// Rail interactions (click expands immediately even if hover-expand is disabled)
document.getElementById('rail-expand-btn').addEventListener('click', () => {
  expandSidebar();
});

document.getElementById('rail-new-note').addEventListener('click', async (e) => {
  e.stopPropagation();
  await api.createNote(
    {
      title: 'Quick Note',
      kind: 'text',
      content: '',
      color: 'butter',
      alwaysOnTop: state.preferences.defaultAlwaysOnTop,
    },
    true
  );
  await refreshData();
});

document.querySelectorAll('[data-rail-filter]').forEach((btn) => {
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    state.activeFilter = btn.getAttribute('data-rail-filter');
    renderSidebarContent();
    await expandSidebar();
  });
});

document.getElementById('rail-settings').addEventListener('click', async (e) => {
  e.stopPropagation();
  await api.openManagerWindow('settings');
});

// Expanded panel interactions
document.getElementById('btn-sidebar-new').addEventListener('click', async () => {
  const isRecFilter = ['daily', 'weekly', 'monthly'].includes(state.activeFilter);
  await api.createNote(
    {
      title: isRecFilter
        ? `${state.activeFilter.charAt(0).toUpperCase() + state.activeFilter.slice(1)} Checklist`
        : 'Quick Note',
      kind: isRecFilter ? 'checklist' : 'text',
      recurrence: isRecFilter ? state.activeFilter : null,
      content: '',
      color: isRecFilter ? 'sage' : 'butter',
      alwaysOnTop: state.preferences.defaultAlwaysOnTop,
    },
    true
  );
  await refreshData();
});

document.getElementById('btn-quick-checklist').addEventListener('click', async () => {
  const rec = ['daily', 'weekly', 'monthly'].includes(state.activeFilter)
    ? state.activeFilter
    : 'daily';
  await api.createNote(
    {
      title: `${rec.charAt(0).toUpperCase() + rec.slice(1)} Checklist`,
      kind: 'checklist',
      recurrence: rec,
      color: rec === 'daily' ? 'butter' : rec === 'weekly' ? 'sage' : 'sky',
      alwaysOnTop: state.preferences.defaultAlwaysOnTop,
    },
    true
  );
  await refreshData();
});

pinBtn.addEventListener('click', async () => {
  const nextPinned = !state.preferences.sidebarPinned;
  state.preferences = { ...state.preferences, sidebarPinned: nextPinned };
  if (nextPinned) state.expanded = true;
  applyAppearance();
  await api.updatePreferences(state.preferences);
});

document.getElementById('btn-sidebar-settings').addEventListener('click', async () => {
  await api.openManagerWindow('settings');
});

document.getElementById('btn-open-manager').addEventListener('click', async () => {
  await api.openManagerWindow('notes');
});

document.querySelectorAll('.cadence-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-filter');
    state.activeFilter = state.activeFilter === target ? 'all' : target;
    renderSidebarContent();
  });
});

// Initialize sidebar window
(async function init() {
  await refreshData();
  await onAppEvent('notes-changed', refreshData);
  await onAppEvent('preferences-changed', refreshData);

  // Midnight local-date rollover check (once per minute, zero mouse polling)
  let lastDay = new Date().toDateString();
  setInterval(() => {
    const today = new Date().toDateString();
    if (today !== lastDay) {
      lastDay = today;
      renderSidebarContent();
    }
  }, 60_000);
})();

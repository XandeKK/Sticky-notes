import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import { getPeriodKey } from './recurrence.js';

const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  expanded: false,
  activeFilter: 'all', // all | daily | weekly | monthly
  pointerInside: false,
  clickLocked: false,
};

const shellEl = document.getElementById('sidebar-shell');
const railChevron = document.getElementById('rail-chevron');
const notesContainer = document.getElementById('sidebar-notes');
const pinBtn = document.getElementById('btn-sidebar-pin');

let collapseTimer = null;
let resizeGuardUntil = 0;

// Race-free native resize state machine (never drops a collapse/expand request)
let desiredExpanded = false;
let lastSyncedExpanded = null;
let syncInFlight = false;
let pendingSync = false;
let transitionSeq = 0;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function getAutoHideDelayMs() {
  const raw = Number(state.preferences.sidebarAutoHideDelayMs ?? 450);
  return Math.max(150, Math.min(2000, Number.isFinite(raw) ? raw : 450));
}

function getConfiguredDimensions() {
  const collapsedWidth = Math.max(
    14,
    Math.min(64, Math.round(Number(state.preferences.sidebarCollapsedWidth ?? 44)))
  );
  const expandedWidth = Math.max(
    220,
    Math.min(400, Math.round(Number(state.preferences.sidebarWidth ?? 280)))
  );
  return { collapsedWidth, expandedWidth };
}

function isPinnedOrAlwaysOpen() {
  return Boolean(state.preferences.sidebarPinned || !state.preferences.sidebarAutoHide);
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
  const align =
    p.sidebarHorizontalAlign === 'floating' || Number(p.sidebarEdgeOffset || 0) > 0
      ? 'floating'
      : 'edge';
  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  const shouldBeExpanded = state.expanded || isPinnedOrAlwaysOpen();
  const activeWidth = shouldBeExpanded ? expandedWidth : collapsedWidth;

  // Synchronize CSS dimensions strictly with the authoritative native window dimensions
  document.documentElement.style.setProperty('--sidebar-collapsed-width', `${collapsedWidth}px`);
  document.documentElement.style.setProperty('--sidebar-expanded-width', `${expandedWidth}px`);
  document.documentElement.style.setProperty('--sidebar-active-width', `${activeWidth}px`);

  document.body.setAttribute('data-side', side);
  shellEl.setAttribute('data-side', side);
  shellEl.setAttribute('data-align', align);
  shellEl.classList.toggle('compact-strip', collapsedWidth < 36);

  // Flip rail chevron direction to point inward toward the screen center
  railChevron.innerHTML =
    side === 'left'
      ? '<path d="m9 18 6-6-6-6" />'
      : '<path d="m15 18-6-6 6-6" />';

  const opacity = p.windowTransparency ? Number(p.sidebarOpacity ?? 0.94) : 1;
  shellEl.style.opacity = String(Math.max(0.65, Math.min(1, opacity)));

  shellEl.classList.toggle('expanded', shouldBeExpanded);
  shellEl.classList.toggle('collapsed', !shouldBeExpanded);
  pinBtn.classList.toggle('active', Boolean(p.sidebarPinned));
  pinBtn.title = p.sidebarPinned ? 'Unpin sidebar (enable auto-collapse)' : 'Pin sidebar expanded';
}

function renderSidebarContent() {
  const daily = computeCadenceStats('daily');
  const weekly = computeCadenceStats('weekly');
  const monthly = computeCadenceStats('monthly');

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
      // Release click lock when launching a note so sidebar can smoothly auto-collapse after use
      state.clickLocked = false;
      await api.openNoteWindow(id);
    });
  });
}

function cancelCollapseTimer(reason) {
  if (collapseTimer !== null) {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    api.logSidebarEvent('auto-hide-timer-cancelled', `reason=${reason}`);
  }
}

/**
 * Serialized, race-free native resize reconciler.
 * Guarantees that rapid mouse enter/leave events NEVER drop a collapse or expand IPC call,
 * and an older collapse can NEVER override a newer expand.
 */
async function syncDesiredNativeState(trigger) {
  pendingSync = true;
  if (syncInFlight) {
    api.logSidebarEvent(
      'native-resize-queued',
      `trigger=${trigger}, desired=${desiredExpanded ? 'expanded' : 'collapsed'}`
    );
    return;
  }

  syncInFlight = true;
  try {
    while (pendingSync) {
      pendingSync = false;
      const targetExpanded = desiredExpanded || isPinnedOrAlwaysOpen();
      const seq = ++transitionSeq;
      const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
      const targetWidth = targetExpanded ? expandedWidth : collapsedWidth;
      const viewportBefore = Math.round(window.innerWidth);

      api.logSidebarEvent(
        targetExpanded ? 'native-expand-request' : 'native-collapse-request',
        `seq=${seq}, trigger=${trigger}, state=${targetExpanded ? 'expanded' : 'collapsed'}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${viewportBefore}px, targetWidth=${targetWidth}px`
      );

      // Guard against synthetic Wayland/GTK pointer-leave glitches emitted during native resize
      resizeGuardUntil = Date.now() + (targetExpanded ? 260 : 180);

      const snapshot = await api.setSidebarExpanded(targetExpanded);
      lastSyncedExpanded = targetExpanded;

      // Only reveal/update DOM if this transition wasn't superseded by a newer expand/collapse
      if (desiredExpanded === targetExpanded || isPinnedOrAlwaysOpen()) {
        state.expanded = targetExpanded;
        applyAppearance();
      }

      api.logSidebarEvent(
        'native-resize-dispatched',
        `seq=${seq}, state=${targetExpanded ? 'expanded' : 'collapsed'}, snapshot=${snapshot ? JSON.stringify(snapshot) : 'none'}, viewportNow=${Math.round(window.innerWidth)}px`
      );

      // If desiredExpanded flipped while awaiting Rust, loop once more to converge immediately
      if ((desiredExpanded || isPinnedOrAlwaysOpen()) !== lastSyncedExpanded) {
        pendingSync = true;
      }
    }
  } finally {
    syncInFlight = false;
  }
}

async function expandSidebar(trigger = 'hover') {
  cancelCollapseTimer(`expand:${trigger}`);
  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  if (desiredExpanded && state.expanded && lastSyncedExpanded === true) {
    return;
  }

  desiredExpanded = true;
  resizeGuardUntil = Date.now() + 260;

  api.logSidebarEvent(
    'sidebar-expand',
    `trigger=${trigger}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${Math.round(window.innerWidth)}px`
  );

  // Resize & reposition native window FIRST, then reveal content inside the expanded window
  await syncDesiredNativeState(`expand:${trigger}`);
}

async function collapseSidebar(trigger = 'auto-hide-timer') {
  cancelCollapseTimer(`collapse:${trigger}`);
  if (isPinnedOrAlwaysOpen()) return;
  if (state.pointerInside && trigger !== 'manual') {
    api.logSidebarEvent('collapse-aborted', 'pointer still inside sidebar');
    return;
  }
  if (!desiredExpanded && !state.expanded && lastSyncedExpanded === false) {
    return;
  }

  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  desiredExpanded = false;
  state.expanded = false;
  state.clickLocked = false;
  resizeGuardUntil = Date.now() + 180;

  // 1. Hide expanded content FIRST (`display: none`) so WebKitGTK drops its minimum width request
  //    down to `collapsedWidth` before the native GTK/Wayland window shrinks.
  applyAppearance();
  await nextFrame();

  // If the mouse re-entered during the 1-frame layout flush, abort collapse immediately!
  if (desiredExpanded || isPinnedOrAlwaysOpen() || (state.pointerInside && trigger !== 'manual')) {
    api.logSidebarEvent('collapse-aborted-after-frame', 'newer expand or pointer re-entry detected');
    return;
  }

  api.logSidebarEvent(
    'sidebar-collapse',
    `trigger=${trigger}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${Math.round(window.innerWidth)}px`
  );

  // 2. Shrink & reposition the actual native Tauri/GTK/Wayland window to `collapsedWidth`
  await syncDesiredNativeState(`collapse:${trigger}`);
}

function scheduleAutoCollapse(source) {
  if (isPinnedOrAlwaysOpen()) return;
  if (state.clickLocked) {
    api.logSidebarEvent('auto-hide-deferred', `source=${source}, reason=click-locked`);
    return;
  }
  const now = Date.now();
  const delayMs = getAutoHideDelayMs();

  // If a Wayland/GTK resize just happened, give the pointer enough time to settle instead of
  // either flickering immediately OR permanently dropping a real mouse exit.
  const effectiveDelay =
    now < resizeGuardUntil ? Math.max(delayMs, resizeGuardUntil - now + 180) : delayMs;

  if (collapseTimer !== null) {
    clearTimeout(collapseTimer);
  }
  api.logSidebarEvent(
    'auto-hide-timer-started',
    `source=${source}, delayMs=${effectiveDelay}`
  );
  collapseTimer = setTimeout(() => {
    collapseTimer = null;
    if (!state.pointerInside && !state.clickLocked && !isPinnedOrAlwaysOpen()) {
      collapseSidebar(`timer:${source}`);
    }
  }, effectiveDelay);
}

function handlePointerEnter(source) {
  state.pointerInside = true;
  cancelCollapseTimer(`enter:${source}`);
  api.logSidebarEvent(
    'hover-enter',
    `source=${source}, expanded=${state.expanded}, desired=${desiredExpanded}, expandOnHover=${state.preferences.sidebarExpandOnHover}`
  );
  if (state.preferences.sidebarExpandOnHover && (!state.expanded || !desiredExpanded)) {
    expandSidebar(`hover:${source}`);
  }
}

function handlePointerLeave(source) {
  const inGuard = Date.now() < resizeGuardUntil;
  state.pointerInside = false;
  api.logSidebarEvent(
    inGuard ? 'hover-leave-during-resize-guard' : 'hover-leave',
    `source=${source}, expanded=${state.expanded}, desired=${desiredExpanded}, pinned=${state.preferences.sidebarPinned}, clickLocked=${state.clickLocked}`
  );
  scheduleAutoCollapse(source);
}

async function refreshData() {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...DEFAULT_PREFERENCES, ...(data.preferences || {}) };

  if (isPinnedOrAlwaysOpen()) {
    desiredExpanded = true;
    state.expanded = true;
    lastSyncedExpanded = true;
    cancelCollapseTimer('pinned-or-autohide-disabled');
  } else if (!state.pointerInside && !state.clickLocked && (state.expanded || desiredExpanded)) {
    // User just enabled auto-hide or unpinned from Settings while mouse is outside
    scheduleAutoCollapse('preferences-changed');
  }

  applyAppearance();
  renderSidebarContent();
}

// Primary DOM pointer enter/leave on the full sidebar shell (never fires when moving between child elements)
shellEl.addEventListener('mouseenter', () => handlePointerEnter('dom-mouseenter'));
shellEl.addEventListener('pointerenter', () => {
  if (!state.pointerInside) handlePointerEnter('dom-pointerenter');
});

// Recover pointerInside immediately if a synthetic Wayland resize-leave fired while cursor stayed inside
shellEl.addEventListener('pointermove', () => {
  if (!state.pointerInside) {
    state.pointerInside = true;
    cancelCollapseTimer('pointermove-inside');
  }
});

shellEl.addEventListener('mouseleave', (e) => {
  if (e.relatedTarget && shellEl.contains(e.relatedTarget)) return;
  handlePointerLeave('dom-mouseleave');
});

// Keep sidebar reliably expanded while user clicks & interacts inside it
shellEl.addEventListener('pointerdown', () => {
  state.pointerInside = true;
  cancelCollapseTimer('pointerdown');
  if (!state.expanded || !desiredExpanded) {
    state.clickLocked = true;
    expandSidebar('click-shell');
  } else {
    state.clickLocked = true;
  }
});

// When focus moves to another application/window, release click lock so auto-hide resumes cleanly
window.addEventListener('blur', () => {
  if (state.clickLocked) {
    state.clickLocked = false;
    api.logSidebarEvent('click-lock-released', 'reason=window-blur');
    if (!state.pointerInside) {
      scheduleAutoCollapse('window-blur');
    }
  }
});

// Rail interactions (clicking anywhere on the collapsed strip expands even when expand-on-hover is off)
document.getElementById('rail-expand-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  state.clickLocked = true;
  expandSidebar('click-rail-button');
});

document.getElementById('rail-view').addEventListener('click', () => {
  if (!state.expanded) {
    state.clickLocked = true;
    expandSidebar('click-rail-strip');
  }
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
    state.clickLocked = true;
    renderSidebarContent();
    await expandSidebar('click-rail-filter');
  });
});

document.getElementById('rail-settings').addEventListener('click', async (e) => {
  e.stopPropagation();
  state.clickLocked = false;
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
  if (nextPinned) {
    desiredExpanded = true;
    state.expanded = true;
    lastSyncedExpanded = true;
    cancelCollapseTimer('pinned');
  } else {
    state.clickLocked = false;
  }
  applyAppearance();
  await api.updatePreferences(state.preferences);
  api.logSidebarEvent('pin-toggled', `pinned=${nextPinned}`);
});

document.getElementById('btn-sidebar-settings').addEventListener('click', async () => {
  state.clickLocked = false;
  await api.openManagerWindow('settings');
});

document.getElementById('btn-open-manager').addEventListener('click', async () => {
  state.clickLocked = false;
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

  // Sync with native GTK3 pointer crossing events so fast pointer exits off the Wayland
  // surface are never lost by WebKitGTK.
  await onAppEvent('sidebar-native-pointer', (kind) => {
    if (kind === 'enter') {
      handlePointerEnter('gtk-native');
    } else if (kind === 'leave') {
      handlePointerLeave('gtk-native');
    }
  });

  // Authoritative confirmation from Rust/GTK after native resize + edge positioning completes
  await onAppEvent('sidebar-geometry-synced', (info) => {
    if (!info || typeof info !== 'object') return;
    const isExp = Boolean(info.expanded);
    lastSyncedExpanded = isExp;
    if (desiredExpanded === isExp || isPinnedOrAlwaysOpen()) {
      state.expanded = isExp;
      if (typeof info.targetWidth === 'number' && info.targetWidth > 0) {
        document.documentElement.style.setProperty('--sidebar-active-width', `${info.targetWidth}px`);
      }
      applyAppearance();
    }
  });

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

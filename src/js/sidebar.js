import { api, DEFAULT_PREFERENCES, onAppEvent } from './api.js';
import { getPeriodKey } from './recurrence.js';

/**
 * Authoritative sidebar state:
 * - `visibility`: mirrors Rust backend's single source of truth ('hidden' | 'collapsed' | 'expanded')
 * - `phase`: explicit auto-hide transition state machine:
 *   'HIDDEN' | 'COLLAPSED' | 'EXPANDING' | 'EXPANDED' | 'COLLAPSE_PENDING' | 'COLLAPSING'
 */
const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  visibility: 'collapsed',
  phase: 'COLLAPSED',
  expanded: false,
  activeFilter: 'all', // all | daily | weekly | monthly
  pointerInside: false,
};

const shellEl = document.getElementById('sidebar-shell');
const railChevron = document.getElementById('rail-chevron');
const notesContainer = document.getElementById('sidebar-notes');
const pinBtn = document.getElementById('btn-sidebar-pin');

let collapseTimer = null;
let resizeGuardUntil = 0;

// Race-free native resize reconciler (never drops a collapse/expand request)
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

function isHidden() {
  return state.visibility === 'hidden' || state.phase === 'HIDDEN';
}

function setPhase(nextPhase, reason = '') {
  if (state.phase === nextPhase) return;
  const prev = state.phase;
  state.phase = nextPhase;
  api.logSidebarEvent(
    'state-transition',
    `${prev} -> ${nextPhase} | visibility=${state.visibility} pinned=${state.preferences.sidebarPinned} autoHide=${state.preferences.sidebarAutoHide} pointerInside=${state.pointerInside}${reason ? ` | reason=${reason}` : ''}`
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
  const shouldBeExpanded = !isHidden() && (state.expanded || isPinnedOrAlwaysOpen());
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
      await api.openNoteWindow(id);
    });
  });
}

function cancelCollapseTimer(reason) {
  if (collapseTimer !== null) {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    api.logSidebarEvent('auto-hide-timer-cancelled', `reason=${reason}, phase=${state.phase}`);
    if (state.phase === 'COLLAPSE_PENDING' && !isHidden()) {
      setPhase(state.expanded || desiredExpanded ? 'EXPANDED' : 'COLLAPSED', `timer-cancelled:${reason}`);
    }
  }
}

/**
 * Serialized, race-free native resize reconciler.
 * Guarantees rapid mouse enter/leave events never drop a collapse or expand IPC call,
 * never issue native resizes while hidden, and converge strictly to the latest desired state.
 */
async function syncDesiredNativeState(trigger) {
  if (isHidden()) {
    api.logSidebarEvent('native-resize-skipped-hidden', `trigger=${trigger}`);
    return;
  }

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
      if (isHidden()) {
        api.logSidebarEvent('native-resize-aborted-hidden', `trigger=${trigger}`);
        break;
      }

      const targetExpanded = desiredExpanded || isPinnedOrAlwaysOpen();
      const seq = ++transitionSeq;
      const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
      const targetWidth = targetExpanded ? expandedWidth : collapsedWidth;
      const viewportBefore = Math.round(window.innerWidth);

      api.logSidebarEvent(
        targetExpanded ? 'native-expand-request' : 'native-collapse-request',
        `seq=${seq}, trigger=${trigger}, state=${targetExpanded ? 'expanded' : 'collapsed'}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${viewportBefore}px, targetWidth=${targetWidth}px`
      );

      // Brief guard window to avoid instant flicker if GTK/Wayland emits a synthetic crossing during resize
      resizeGuardUntil = Date.now() + (targetExpanded ? 240 : 160);

      const snapshot = await api.setSidebarExpanded(targetExpanded);
      if (isHidden() || snapshot === null) {
        api.logSidebarEvent(
          'native-resize-ignored-hidden',
          `seq=${seq}, visibility=${state.visibility}`
        );
        break;
      }

      lastSyncedExpanded = targetExpanded;

      // Only update DOM if this transition wasn't superseded by a newer expand/collapse
      if (desiredExpanded === targetExpanded || isPinnedOrAlwaysOpen()) {
        state.expanded = targetExpanded;
        state.visibility = targetExpanded ? 'expanded' : 'collapsed';
        setPhase(targetExpanded ? 'EXPANDED' : 'COLLAPSED', `synced:${trigger}`);
        applyAppearance();
      }

      api.logSidebarEvent(
        'native-resize-dispatched',
        `seq=${seq}, state=${targetExpanded ? 'expanded' : 'collapsed'}, snapshot=${snapshot ? JSON.stringify(snapshot) : 'none'}, viewportNow=${Math.round(window.innerWidth)}px`
      );

      // If desiredExpanded flipped while awaiting Rust, loop immediately to converge
      if (!isHidden() && (desiredExpanded || isPinnedOrAlwaysOpen()) !== lastSyncedExpanded) {
        pendingSync = true;
      }
    }
  } finally {
    syncInFlight = false;
  }
}

async function expandSidebar(trigger = 'hover') {
  if (isHidden()) return;
  cancelCollapseTimer(`expand:${trigger}`);

  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  if (desiredExpanded && state.expanded && lastSyncedExpanded === true && state.phase === 'EXPANDED') {
    return;
  }

  desiredExpanded = true;
  resizeGuardUntil = Date.now() + 240;
  setPhase('EXPANDING', trigger);

  api.logSidebarEvent(
    'sidebar-expand',
    `trigger=${trigger}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${Math.round(window.innerWidth)}px`
  );

  // Resize & reposition native window FIRST, then reveal expanded panel content
  await syncDesiredNativeState(`expand:${trigger}`);
}

async function collapseSidebar(trigger = 'auto-hide-timer') {
  cancelCollapseTimer(`collapse:${trigger}`);
  if (isHidden() || isPinnedOrAlwaysOpen()) return;
  if (state.pointerInside && trigger !== 'manual') {
    api.logSidebarEvent('collapse-aborted', 'pointer still inside sidebar');
    setPhase(state.expanded ? 'EXPANDED' : 'COLLAPSED', 'pointer-reentered');
    return;
  }
  if (!desiredExpanded && !state.expanded && lastSyncedExpanded === false && state.phase === 'COLLAPSED') {
    return;
  }

  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  desiredExpanded = false;
  state.expanded = false;
  resizeGuardUntil = Date.now() + 160;
  setPhase('COLLAPSING', trigger);

  // 1. Hide expanded content FIRST (`display: none`) so WebKitGTK drops its minimum width
  //    request to `collapsedWidth` before the native GTK/Wayland window shrinks.
  applyAppearance();
  await nextFrame();

  // If the mouse re-entered or the sidebar was hidden during the 1-frame layout flush, abort safely!
  if (isHidden() || desiredExpanded || isPinnedOrAlwaysOpen() || (state.pointerInside && trigger !== 'manual')) {
    api.logSidebarEvent(
      'collapse-aborted-after-frame',
      `hidden=${isHidden()}, desired=${desiredExpanded}, pointerInside=${state.pointerInside}`
    );
    return;
  }

  api.logSidebarEvent(
    'sidebar-collapse',
    `trigger=${trigger}, cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px, viewportBefore=${Math.round(window.innerWidth)}px`
  );

  // 2. Shrink & reposition the native Tauri/GTK/Wayland window to `collapsedWidth`
  await syncDesiredNativeState(`collapse:${trigger}`);
}

function scheduleAutoCollapse(source) {
  if (isHidden() || isPinnedOrAlwaysOpen()) return;

  // Nothing to collapse if already settled in collapsed state
  if (!state.expanded && !desiredExpanded && lastSyncedExpanded === false) {
    return;
  }

  const now = Date.now();
  const delayMs = getAutoHideDelayMs();

  // If a Wayland/GTK resize just completed, extend the delay slightly so any synthetic crossing
  // can settle without either flickering immediately OR permanently dropping a real mouse exit.
  const effectiveDelay =
    now < resizeGuardUntil ? Math.max(delayMs, resizeGuardUntil - now + 140) : delayMs;

  if (collapseTimer !== null) {
    clearTimeout(collapseTimer);
  }
  setPhase('COLLAPSE_PENDING', source);
  api.logSidebarEvent(
    'auto-hide-timer-started',
    `source=${source}, delayMs=${effectiveDelay}`
  );
  collapseTimer = setTimeout(() => {
    collapseTimer = null;
    if (!isHidden() && !state.pointerInside && !isPinnedOrAlwaysOpen()) {
      collapseSidebar(`timer:${source}`);
    }
  }, effectiveDelay);
}

function handlePointerEnter(source) {
  if (isHidden()) return;
  state.pointerInside = true;
  cancelCollapseTimer(`enter:${source}`);
  api.logSidebarEvent(
    'hover-enter',
    `source=${source}, phase=${state.phase}, expanded=${state.expanded}, desired=${desiredExpanded}, expandOnHover=${state.preferences.sidebarExpandOnHover}`
  );
  if (state.preferences.sidebarExpandOnHover && (!state.expanded || !desiredExpanded)) {
    expandSidebar(`hover:${source}`);
  }
}

function handlePointerLeave(source) {
  if (isHidden()) return;
  const inGuard = Date.now() < resizeGuardUntil;
  state.pointerInside = false;
  api.logSidebarEvent(
    inGuard ? 'hover-leave-during-resize-guard' : 'hover-leave',
    `source=${source}, phase=${state.phase}, expanded=${state.expanded}, desired=${desiredExpanded}, pinned=${state.preferences.sidebarPinned}, autoHide=${state.preferences.sidebarAutoHide}`
  );
  scheduleAutoCollapse(source);
}

function applyAuthoritativeSidebarState(payload) {
  if (!payload || typeof payload !== 'object') return;
  const nextVis = payload.visibility;
  if (!['hidden', 'collapsed', 'expanded'].includes(nextVis)) return;

  const wasHidden = isHidden();
  state.visibility = nextVis;

  api.logSidebarEvent(
    'authoritative-state-sync',
    `visibility=${nextVis}, wasHidden=${wasHidden}, seq=${payload.seq ?? 'n/a'}`
  );

  if (nextVis === 'hidden') {
    cancelCollapseTimer('sidebar-hidden');
    state.pointerInside = false;
    state.expanded = false;
    desiredExpanded = false;
    lastSyncedExpanded = false;
    setPhase('HIDDEN', 'rust-sidebar-state-changed');
    applyAppearance();
    return;
  }

  const isExp = nextVis === 'expanded';
  if (wasHidden) {
    // Freshly shown after being hidden: clear any stale pointer/timer state so auto-hide starts clean.
    cancelCollapseTimer('sidebar-reshown');
    state.pointerInside = false;
    state.expanded = isExp;
    desiredExpanded = isExp;
    lastSyncedExpanded = isExp;
    setPhase(isExp ? 'EXPANDED' : 'COLLAPSED', 'reshown-from-hidden');
    applyAppearance();
    return;
  }

  // While visible, synchronize if this matches or overrides pin/preferences changes
  if (isExp && isPinnedOrAlwaysOpen()) {
    cancelCollapseTimer('pinned-state-sync');
    state.expanded = true;
    desiredExpanded = true;
    lastSyncedExpanded = true;
    setPhase('EXPANDED', 'pinned-state-sync');
    applyAppearance();
  }
}

async function refreshData() {
  const data = await api.getAllData();
  state.notes = data.notes || [];
  state.tasks = data.tasks || [];
  state.completions = data.completions || [];
  state.preferences = { ...DEFAULT_PREFERENCES, ...(data.preferences || {}) };

  if (!isHidden()) {
    if (isPinnedOrAlwaysOpen()) {
      desiredExpanded = true;
      state.expanded = true;
      lastSyncedExpanded = true;
      state.visibility = 'expanded';
      cancelCollapseTimer('pinned-or-autohide-disabled');
      setPhase('EXPANDED', 'pinned-or-autohide-disabled');
    } else if (!state.pointerInside && (state.expanded || desiredExpanded)) {
      // User just enabled auto-hide or unpinned from Settings while mouse is outside
      scheduleAutoCollapse('preferences-changed');
    }
  }

  applyAppearance();
  renderSidebarContent();
}

// Primary DOM pointer enter/leave on the sidebar shell (never fires when moving between child elements)
shellEl.addEventListener('mouseenter', () => handlePointerEnter('dom-mouseenter'));
shellEl.addEventListener('pointerenter', () => {
  if (!state.pointerInside) handlePointerEnter('dom-pointerenter');
});

// Recover pointerInside immediately if a synthetic Wayland resize-leave fired while cursor stayed inside
shellEl.addEventListener('pointermove', () => {
  if (isHidden()) return;
  if (!state.pointerInside) {
    state.pointerInside = true;
    cancelCollapseTimer('pointermove-inside');
  }
});

shellEl.addEventListener('mouseleave', (e) => {
  if (e.relatedTarget && shellEl.contains(e.relatedTarget)) return;
  handlePointerLeave('dom-mouseleave');
});

// Secondary safety net: fast cursor exits off the WebView viewport always fire documentElement mouseleave
document.documentElement.addEventListener('mouseleave', () => {
  if (state.pointerInside) {
    handlePointerLeave('doc-mouseleave');
  }
});

// Clicking inside the sidebar keeps it expanded while the user interacts inside it;
// once the pointer leaves the sidebar, normal auto-hide resumes (unless Pinned).
shellEl.addEventListener('pointerdown', () => {
  if (isHidden()) return;
  state.pointerInside = true;
  cancelCollapseTimer('pointerdown');
  if (!state.expanded || !desiredExpanded) {
    expandSidebar('click-shell');
  }
});

// If focus moves to another window while pointer is already outside, ensure collapse is scheduled
window.addEventListener('blur', () => {
  if (!isHidden() && !state.pointerInside && !isPinnedOrAlwaysOpen() && (state.expanded || desiredExpanded)) {
    scheduleAutoCollapse('window-blur');
  }
});

// Rail interactions (clicking anywhere on the collapsed strip expands even when expand-on-hover is off)
document.getElementById('rail-expand-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  expandSidebar('click-rail-button');
});

document.getElementById('rail-view').addEventListener('click', () => {
  if (!state.expanded) {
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
    renderSidebarContent();
    await expandSidebar('click-rail-filter');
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
  if (nextPinned) {
    desiredExpanded = true;
    state.expanded = true;
    lastSyncedExpanded = true;
    state.visibility = 'expanded';
    cancelCollapseTimer('pinned');
    setPhase('EXPANDED', 'pin-enabled');
  }
  applyAppearance();
  await api.updatePreferences(state.preferences);
  api.logSidebarEvent('pin-toggled', `pinned=${nextPinned}`);
  if (!nextPinned && !state.pointerInside && !isPinnedOrAlwaysOpen()) {
    scheduleAutoCollapse('unpinned');
  }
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
  const initialVis = await api.getSidebarVisibility();
  if (['hidden', 'collapsed', 'expanded'].includes(initialVis)) {
    state.visibility = initialVis;
    state.expanded = initialVis === 'expanded';
    desiredExpanded = state.expanded;
    lastSyncedExpanded = state.expanded;
    state.phase =
      initialVis === 'hidden'
        ? 'HIDDEN'
        : initialVis === 'expanded'
          ? 'EXPANDED'
          : 'COLLAPSED';
  }

  await refreshData();
  await onAppEvent('notes-changed', refreshData);
  await onAppEvent('preferences-changed', refreshData);
  await onAppEvent('sidebar-state-changed', applyAuthoritativeSidebarState);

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
    if (!info || typeof info !== 'object' || isHidden()) return;
    const isExp = Boolean(info.expanded);
    lastSyncedExpanded = isExp;
    if (desiredExpanded === isExp || isPinnedOrAlwaysOpen()) {
      state.expanded = isExp;
      state.visibility = isExp ? 'expanded' : 'collapsed';
      if (state.phase !== 'COLLAPSE_PENDING') {
        setPhase(isExp ? 'EXPANDED' : 'COLLAPSED', 'geometry-synced');
      }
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

import { getCurrentWindow } from '@tauri-apps/api/window';
import { api, DEFAULT_PREFERENCES, isNativeTauri, onAppEvent } from './api.js';
import { getPeriodKey } from './recurrence.js';

/**
 * Single authoritative sidebar state shared across hover detection, viewport sync,
 * and Rust native window resize confirmations.
 *
 * Phases:
 * - 'HIDDEN'           : Sidebar window is explicitly hidden via Toggle/Close/Settings
 * - 'COLLAPSED'        : Native window settled at configured collapsed activation strip width
 * - 'EXPANDING'        : Native expand requested; awaiting Rust `sidebar-geometry-synced`
 * - 'EXPANDED'         : Native window settled at configured expanded panel width
 * - 'COLLAPSE_PENDING' : Pointer exited; single authoritative auto-hide timer running
 * - 'COLLAPSING'       : Native collapse requested; awaiting Rust `sidebar-geometry-synced`
 */
const state = {
  notes: [],
  tasks: [],
  completions: [],
  preferences: { ...DEFAULT_PREFERENCES },
  visibility: 'collapsed', // 'hidden' | 'collapsed' | 'expanded'
  phase: 'COLLAPSED',
  expanded: false,
  activeFilter: 'all', // all | daily | weekly | monthly
  pointerInside: false,
  nativeWidth: 44,
  viewportWidth: Math.round(window.innerWidth || 0),
  requestedTargetWidth: 44,
  latestRequestedSeq: 0,
  lastCompletedSeq: 0,
};

const shellEl = document.getElementById('sidebar-shell');
const railChevron = document.getElementById('rail-chevron');
const notesContainer = document.getElementById('sidebar-notes');
const pinBtn = document.getElementById('btn-sidebar-pin');

// Race-free native resize reconciler (never drops a collapse/expand transition)
let desiredExpanded = false;
let lastSyncedExpanded = null;
let syncInFlight = false;
let pendingSync = false;
let pendingNativeCompletion = null; // { seq, expanded, targetWidth, trigger, fallbackTimer }

// Guard constants tuned for Wayland + GTK3 + WebKitGTK IPC ordering
const POST_LEAVE_POINTERMOVE_GUARD_MS = 180;
const NATIVE_SYNC_FALLBACK_MS = 380;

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

function measureViewportWidth() {
  const w = Math.round(window.innerWidth || document.documentElement.clientWidth || 0);
  state.viewportWidth = w;
  return w;
}

function isCurrentlyWiderThanCollapsed() {
  const { collapsedWidth } = getConfiguredDimensions();
  const vpW = measureViewportWidth();
  return state.nativeWidth > collapsedWidth + 2 || vpW > collapsedWidth + 2;
}

function formatCoords(x, y) {
  if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
    return `(${Math.round(x)},${Math.round(y)})`;
  }
  return 'n/a';
}

function diagContext(extra = {}) {
  const vpW = measureViewportWidth();
  const parts = [];
  if (extra.source !== undefined) parts.push(`source=${extra.source}`);
  if (extra.coords !== undefined) parts.push(`coords=${extra.coords}`);
  parts.push(`state=${state.phase}/${state.visibility}`);
  parts.push(`pointerInside=${state.pointerInside}`);
  parts.push(`timerId=${HoverManager.activeTimerId ?? 'none'}`);
  if (extra.cancelledTimerId !== undefined) {
    parts.push(`cancelledTimerId=${extra.cancelledTimerId ?? 'none'}`);
  }
  parts.push(`nativeWidth=${state.nativeWidth}px`);
  parts.push(`viewportWidth=${vpW}px`);
  parts.push(`targetWidth=${state.requestedTargetWidth}px`);
  parts.push(`seq=${state.lastCompletedSeq}/${state.latestRequestedSeq}`);
  if (extra.reason) parts.push(`reason=${extra.reason}`);
  if (extra.detail) parts.push(extra.detail);
  return parts.join(', ');
}

function setPhase(nextPhase, reason = '') {
  if (state.phase === nextPhase) return;
  const prev = state.phase;
  state.phase = nextPhase;
  api.logSidebarEvent(
    'state-transition',
    `${prev} -> ${nextPhase} | ${diagContext({ reason })}`
  );
}

function clearPendingNativeCompletion() {
  if (pendingNativeCompletion?.fallbackTimer) {
    clearTimeout(pendingNativeCompletion.fallbackTimer);
  }
  pendingNativeCompletion = null;
}

/**
 * Single Authoritative Hover State Manager.
 *
 * Coordinates both native GTK3 Wayland boundary crossing events (`gtk-native`) and DOM
 * pointer events (`dom-mouseenter`, `dom-mouseleave`, `doc-mouseleave`, `dom-pointermove`)
 * through one deduplicated funnel so:
 * - Only ONE auto-hide timer can ever be active at a time (`activeTimerId`).
 * - Duplicate enter/leave events from different sources never restart timers or fight.
 * - Stale buffered WebKitGTK `pointermove` events arriving right after a native GTK leave
 *   can never falsely flip `pointerInside = true` or cancel a pending collapse.
 * - Genuine mouse re-entry always cancels any active collapse timer immediately.
 */
const HoverManager = {
  timerSeq: 0,
  activeTimerId: null,
  activeTimerHandle: null,
  activeTimerSource: null,
  lastNativeLeaveAt: 0,
  lastNativeEnterAt: 0,
  resizeGuardUntil: 0,

  cancelTimer(reason, source = 'internal', coords = 'n/a') {
    if (this.activeTimerHandle === null) return null;
    const cancelledId = this.activeTimerId;
    clearTimeout(this.activeTimerHandle);
    this.activeTimerHandle = null;
    this.activeTimerId = null;
    this.activeTimerSource = null;
    api.logSidebarEvent(
      'auto-hide-timer-cancelled',
      diagContext({ source, coords, cancelledTimerId: cancelledId, reason })
    );
    if (state.phase === 'COLLAPSE_PENDING' && !isHidden()) {
      setPhase(
        state.expanded || desiredExpanded ? 'EXPANDED' : 'COLLAPSED',
        `timer-cancelled:${reason}`
      );
    }
    return cancelledId;
  },

  scheduleCollapse(source, coords = 'n/a') {
    if (isHidden()) {
      api.logSidebarEvent('transition-rejected', diagContext({ source, coords, reason: 'sidebar-hidden' }));
      return;
    }
    if (isPinnedOrAlwaysOpen()) {
      api.logSidebarEvent('transition-rejected', diagContext({ source, coords, reason: 'pinned-or-autohide-disabled' }));
      return;
    }

    // Nothing to collapse if already settled at collapsed width
    if (!state.expanded && !desiredExpanded && state.phase === 'COLLAPSED' && !isCurrentlyWiderThanCollapsed()) {
      api.logSidebarEvent('transition-rejected', diagContext({ source, coords, reason: 'already-collapsed' }));
      return;
    }

    // Deduplicate: if a collapse timer is ALREADY running, keep it instead of creating a duplicate
    if (this.activeTimerHandle !== null && this.activeTimerId !== null) {
      api.logSidebarEvent(
        'hover-deduplicated',
        diagContext({
          source,
          coords,
          reason: `timer-already-active(owner=${this.activeTimerSource})`,
        })
      );
      return;
    }

    const now = Date.now();
    const delayMs = getAutoHideDelayMs();
    const effectiveDelay =
      now < this.resizeGuardUntil ? Math.max(delayMs, this.resizeGuardUntil - now + 120) : delayMs;

    const timerId = ++this.timerSeq;
    this.activeTimerId = timerId;
    this.activeTimerSource = source;
    setPhase('COLLAPSE_PENDING', `timer-started:${source}`);

    api.logSidebarEvent(
      'auto-hide-timer-started',
      diagContext({
        source,
        coords,
        cancelledTimerId: null,
        detail: `delayMs=${effectiveDelay}`,
      })
    );

    this.activeTimerHandle = setTimeout(() => {
      // Stale timer guard: never allow a cancelled or superseded timer callback to execute
      if (this.activeTimerId !== timerId) {
        api.logSidebarEvent(
          'stale-timer-discarded',
          diagContext({ source, coords, reason: `callbackTimerId=${timerId}` })
        );
        return;
      }

      this.activeTimerHandle = null;
      this.activeTimerId = null;
      this.activeTimerSource = null;

      if (isHidden() || state.pointerInside || isPinnedOrAlwaysOpen()) {
        api.logSidebarEvent(
          'timer-expired-rejected',
          diagContext({
            source,
            coords,
            reason: isHidden()
              ? 'sidebar-hidden'
              : state.pointerInside
                ? 'pointer-inside'
                : 'pinned-or-autohide-disabled',
          })
        );
        return;
      }

      collapseSidebar(`timer#${timerId}:${source}`);
    }, effectiveDelay);
  },

  handleEvent({ kind, source, x = null, y = null, nativeWidth = null, mode = null, detail = null }) {
    const now = Date.now();
    const coords = formatCoords(x, y);

    if (typeof nativeWidth === 'number' && nativeWidth > 0) {
      state.nativeWidth = Math.round(nativeWidth);
    }

    if (isHidden()) {
      if (kind !== 'move') {
        api.logSidebarEvent('hover-ignored', diagContext({ source, coords, reason: 'sidebar-hidden' }));
      }
      return;
    }

    if (kind === 'enter') {
      if (source === 'gtk-native') {
        this.lastNativeEnterAt = now;
      }

      const wasInside = state.pointerInside;
      state.pointerInside = true;
      const cancelledTimerId = this.cancelTimer(`enter:${source}`, source, coords);

      if (wasInside) {
        // Already inside: still ensure we expand if we were somehow collapsing/collapsed with hover enabled
        if (
          state.preferences.sidebarExpandOnHover &&
          (!desiredExpanded || state.phase === 'COLLAPSED' || state.phase === 'COLLAPSING')
        ) {
          api.logSidebarEvent(
            'hover-enter-recover-expand',
            diagContext({ source, coords, cancelledTimerId, reason: 'inside-but-not-expanded' })
          );
          expandSidebar(`hover-recover:${source}`);
        } else {
          api.logSidebarEvent(
            'hover-deduplicated',
            diagContext({
              source,
              coords,
              cancelledTimerId,
              reason: 'already-inside',
              detail: mode ? `mode=${mode}, detail=${detail}` : '',
            })
          );
        }
        return;
      }

      api.logSidebarEvent(
        'hover-enter',
        diagContext({
          source,
          coords,
          cancelledTimerId,
          detail: `expandOnHover=${state.preferences.sidebarExpandOnHover}${mode ? `, mode=${mode}, detail=${detail}` : ''}`,
        })
      );

      if (state.preferences.sidebarExpandOnHover && (!state.expanded || !desiredExpanded)) {
        expandSidebar(`hover:${source}`);
      }
      return;
    }

    if (kind === 'leave') {
      if (source === 'gtk-native') {
        this.lastNativeLeaveAt = now;
      }

      const wasInside = state.pointerInside;
      state.pointerInside = false;

      if (isPinnedOrAlwaysOpen()) {
        api.logSidebarEvent(
          'hover-ignored',
          diagContext({ source, coords, reason: 'pinned-or-autohide-disabled' })
        );
        return;
      }

      // Deduplicate secondary leave source (e.g. dom-mouseleave arriving right after gtk-native)
      if (!wasInside && this.activeTimerId !== null) {
        api.logSidebarEvent(
          'hover-deduplicated',
          diagContext({
            source,
            coords,
            reason: `already-outside-timer-running(owner=${this.activeTimerSource})`,
          })
        );
        return;
      }

      if (!wasInside && !state.expanded && !desiredExpanded && !isCurrentlyWiderThanCollapsed()) {
        api.logSidebarEvent(
          'hover-deduplicated',
          diagContext({ source, coords, reason: 'already-outside-and-collapsed' })
        );
        return;
      }

      const inGuard = now < this.resizeGuardUntil;
      api.logSidebarEvent(
        inGuard ? 'hover-leave-during-resize-guard' : 'hover-leave',
        diagContext({
          source,
          coords,
          detail: mode ? `mode=${mode}, detail=${detail}` : '',
        })
      );

      this.scheduleCollapse(source, coords);
      return;
    }

    if (kind === 'move') {
      // If pointer is already known inside, do nothing (zero per-pixel log noise)
      if (state.pointerInside) return;

      // CRITICAL: Reject buffered WebKitGTK pointermove events flushed right after a native
      // GTK Wayland wl_pointer.leave! Previously this caused intermittent stuck-open sidebars.
      const msSinceNativeLeave = now - this.lastNativeLeaveAt;
      if (msSinceNativeLeave < POST_LEAVE_POINTERMOVE_GUARD_MS) {
        api.logSidebarEvent(
          'hover-ignored',
          diagContext({
            source,
            coords,
            reason: `post-leave-pointermove-guard(${msSinceNativeLeave}ms<${POST_LEAVE_POINTERMOVE_GUARD_MS}ms)`,
          })
        );
        return;
      }

      if (state.phase === 'COLLAPSING') {
        api.logSidebarEvent(
          'hover-ignored',
          diagContext({ source, coords, reason: 'pointermove-during-collapsing' })
        );
        return;
      }

      // Require coordinates strictly inside the visible shell bounds (exclude 2px surface border)
      const rect = shellEl.getBoundingClientRect();
      const strictlyInterior =
        typeof x === 'number' &&
        typeof y === 'number' &&
        x > rect.left + 2 &&
        x < rect.right - 2 &&
        y > rect.top + 2 &&
        y < rect.bottom - 2;

      if (!strictlyInterior) {
        api.logSidebarEvent(
          'hover-ignored',
          diagContext({ source, coords, reason: 'pointermove-not-strictly-interior' })
        );
        return;
      }

      // Genuine interior movement after a synthetic resize-leave: recover pointerInside safely
      state.pointerInside = true;
      const cancelledTimerId = this.cancelTimer('interior-pointermove', source, coords);
      api.logSidebarEvent(
        'hover-recovered-pointermove',
        diagContext({ source, coords, cancelledTimerId })
      );
      if (state.preferences.sidebarExpandOnHover && (!state.expanded || !desiredExpanded)) {
        expandSidebar(`hover-move:${source}`);
      }
    }
  },
};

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

  // Synchronize CSS dimensions strictly with authoritative dimensions (clamped to 100% viewport in CSS)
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
          const label = note.recurrence
            ? note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)
            : 'Regular';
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

/**
 * Finalizes the frontend sidebar state ONLY AFTER the matching (or newer) native GTK
 * resize operation has completed (`sidebar-geometry-synced` or non-native fallback).
 */
function finalizeNativeTransition({ seq, expanded, actualWidth, targetWidth, reason }) {
  if (isHidden()) {
    api.logSidebarEvent('transition-rejected', diagContext({ reason: `finalize-while-hidden(seq=${seq})` }));
    return;
  }

  // Discard stale asynchronous callbacks from superseded sequence IDs
  if (seq > 0 && seq < state.latestRequestedSeq) {
    api.logSidebarEvent(
      'stale-callback-discarded',
      diagContext({
        reason: `geometry-seq=${seq} < latestRequestedSeq=${state.latestRequestedSeq} (${reason})`,
      })
    );
    return;
  }

  clearPendingNativeCompletion();
  if (seq > state.lastCompletedSeq) {
    state.lastCompletedSeq = seq;
  }
  if (typeof actualWidth === 'number' && actualWidth > 0) {
    state.nativeWidth = Math.round(actualWidth);
  }
  lastSyncedExpanded = expanded;

  const matchesLatestDesired = (desiredExpanded || isPinnedOrAlwaysOpen()) === expanded;
  if (!matchesLatestDesired) {
    api.logSidebarEvent(
      'native-sync-diverged-reconciling',
      diagContext({
        reason: `completed=${expanded ? 'expanded' : 'collapsed'}, desired=${desiredExpanded ? 'expanded' : 'collapsed'}`,
      })
    );
    syncDesiredNativeState('reconcile-after-complete');
    return;
  }

  state.expanded = expanded;
  state.visibility = expanded ? 'expanded' : 'collapsed';
  if (typeof targetWidth === 'number' && targetWidth > 0) {
    state.requestedTargetWidth = Math.round(targetWidth);
    document.documentElement.style.setProperty('--sidebar-active-width', `${Math.round(targetWidth)}px`);
  }

  // Preserve COLLAPSE_PENDING if the pointer already exited while an expand was still completing!
  if (expanded && HoverManager.activeTimerId !== null && !state.pointerInside && !isPinnedOrAlwaysOpen()) {
    setPhase('COLLAPSE_PENDING', `expand-completed-while-timer-active:${reason}`);
  } else {
    setPhase(expanded ? 'EXPANDED' : 'COLLAPSED', `native-confirmed:${reason}`);
  }

  applyAppearance();

  // Verify WebKitGTK viewport convergence on the next animation frame (after GTK size-allocate)
  requestAnimationFrame(() => {
    const vpW = measureViewportWidth();
    const shellW = Math.round(shellEl.getBoundingClientRect().width);
    const mismatch = Math.abs(vpW - state.nativeWidth) > 2;
    api.logSidebarEvent(
      mismatch ? 'viewport-sync-mismatch' : 'viewport-sync-verified',
      diagContext({
        reason,
        detail: `shellWidth=${shellW}px, expectedNative=${state.nativeWidth}px, matched=${!mismatch}`,
      })
    );
    if (mismatch) {
      applyAppearance();
    }
  });
}

/**
 * Serialized, sequence-gated native resize dispatcher.
 * Sends `set_sidebar_expanded` to Rust and waits for Rust's `sidebar-geometry-synced`
 * confirmation before marking the final EXPANDED/COLLAPSED state.
 */
async function syncDesiredNativeState(trigger) {
  if (isHidden()) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'native-sync-hidden' }));
    return;
  }

  pendingSync = true;
  if (syncInFlight) {
    api.logSidebarEvent(
      'native-resize-queued',
      diagContext({ source: trigger, detail: `desired=${desiredExpanded ? 'expanded' : 'collapsed'}` })
    );
    return;
  }

  syncInFlight = true;
  try {
    while (pendingSync) {
      pendingSync = false;
      if (isHidden()) {
        api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'aborted-hidden' }));
        break;
      }

      const targetExpanded = desiredExpanded || isPinnedOrAlwaysOpen();
      const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
      const targetWidth = targetExpanded ? expandedWidth : collapsedWidth;
      state.requestedTargetWidth = targetWidth;

      api.logSidebarEvent(
        targetExpanded ? 'native-expand-request' : 'native-collapse-request',
        diagContext({
          source: trigger,
          detail: `cfgCollapsed=${collapsedWidth}px, cfgExpanded=${expandedWidth}px`,
        })
      );

      HoverManager.resizeGuardUntil = Date.now() + (targetExpanded ? 240 : 160);

      const snapshot = await api.setSidebarExpanded(targetExpanded);
      if (isHidden() || snapshot === null) {
        api.logSidebarEvent(
          'transition-rejected',
          diagContext({ source: trigger, reason: 'rust-returned-none-or-hidden' })
        );
        break;
      }

      const rustSeq = typeof snapshot?.seq === 'number' ? snapshot.seq : 0;
      if (rustSeq > state.latestRequestedSeq) {
        state.latestRequestedSeq = rustSeq;
      }

      api.logSidebarEvent(
        'native-resize-queued-gtk',
        diagContext({
          source: trigger,
          detail: `rustSeq=${rustSeq}, snapshotTarget=${snapshot?.targetWidth ?? targetWidth}px`,
        })
      );

      // Register pending completion so final state updates ONLY once GTK emits `sidebar-geometry-synced`
      clearPendingNativeCompletion();
      const expectedSeq = rustSeq;
      const fallbackTimer = setTimeout(() => {
        if (
          pendingNativeCompletion &&
          pendingNativeCompletion.seq === expectedSeq &&
          state.lastCompletedSeq < expectedSeq
        ) {
          finalizeNativeTransition({
            seq: expectedSeq,
            expanded: targetExpanded,
            actualWidth: targetWidth,
            targetWidth,
            reason: `fallback-timeout:${trigger}`,
          });
        }
      }, NATIVE_SYNC_FALLBACK_MS);

      pendingNativeCompletion = {
        seq: expectedSeq,
        expanded: targetExpanded,
        targetWidth,
        trigger,
        fallbackTimer,
      };

      // If `sidebar-geometry-synced` already arrived while awaiting IPC, finalize immediately
      if (expectedSeq > 0 && state.lastCompletedSeq >= expectedSeq) {
        finalizeNativeTransition({
          seq: state.lastCompletedSeq,
          expanded: targetExpanded,
          actualWidth: state.nativeWidth || targetWidth,
          targetWidth,
          reason: `already-synced:${trigger}`,
        });
      }

      // If desiredExpanded flipped while awaiting Rust IPC, loop immediately to dispatch latest target
      if (!isHidden() && (desiredExpanded || isPinnedOrAlwaysOpen()) !== targetExpanded) {
        pendingSync = true;
      }
    }
  } finally {
    syncInFlight = false;
  }
}

async function expandSidebar(trigger = 'hover') {
  if (isHidden()) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'expand-while-hidden' }));
    return;
  }

  HoverManager.cancelTimer(`expand:${trigger}`, trigger);

  const { expandedWidth } = getConfiguredDimensions();
  if (
    desiredExpanded &&
    state.expanded &&
    lastSyncedExpanded === true &&
    state.phase === 'EXPANDED' &&
    Math.abs(state.nativeWidth - expandedWidth) <= 2
  ) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'already-expanded' }));
    return;
  }

  desiredExpanded = true;
  state.requestedTargetWidth = expandedWidth;
  HoverManager.resizeGuardUntil = Date.now() + 240;
  setPhase('EXPANDING', trigger);

  // Resize & reposition native window FIRST, then reveal expanded panel when native sync completes
  await syncDesiredNativeState(`expand:${trigger}`);
}

async function collapseSidebar(trigger = 'auto-hide-timer') {
  HoverManager.cancelTimer(`collapse:${trigger}`, trigger);

  if (isHidden()) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'collapse-while-hidden' }));
    return;
  }
  if (isPinnedOrAlwaysOpen()) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'collapse-while-pinned' }));
    return;
  }
  if (state.pointerInside && trigger !== 'manual') {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'pointer-still-inside' }));
    setPhase(state.expanded ? 'EXPANDED' : 'COLLAPSED', 'collapse-aborted-pointer-inside');
    return;
  }
  if (
    !desiredExpanded &&
    !state.expanded &&
    lastSyncedExpanded === false &&
    state.phase === 'COLLAPSED' &&
    !isCurrentlyWiderThanCollapsed()
  ) {
    api.logSidebarEvent('transition-rejected', diagContext({ source: trigger, reason: 'already-collapsed' }));
    return;
  }

  const { collapsedWidth } = getConfiguredDimensions();
  desiredExpanded = false;
  state.expanded = false;
  state.requestedTargetWidth = collapsedWidth;
  HoverManager.resizeGuardUntil = Date.now() + 160;
  setPhase('COLLAPSING', trigger);

  // 1. Hide expanded content FIRST (`display: none`) so WebKitGTK drops its minimum width
  //    request to `collapsedWidth` before the native GTK/Wayland window shrinks.
  applyAppearance();
  await nextFrame();

  // If the mouse re-entered or the sidebar was hidden during the 1-frame layout flush, abort safely!
  if (
    isHidden() ||
    desiredExpanded ||
    isPinnedOrAlwaysOpen() ||
    (state.pointerInside && trigger !== 'manual')
  ) {
    api.logSidebarEvent(
      'transition-rejected',
      diagContext({ source: trigger, reason: 'collapse-aborted-after-frame' })
    );
    return;
  }

  // 2. Shrink & reposition the native Tauri/GTK/Wayland window to `collapsedWidth`
  await syncDesiredNativeState(`collapse:${trigger}`);
}

function applyAuthoritativeSidebarState(payload) {
  if (!payload || typeof payload !== 'object') return;
  const nextVis = payload.visibility;
  if (!['hidden', 'collapsed', 'expanded'].includes(nextVis)) return;

  const eventSeq = typeof payload.seq === 'number' ? payload.seq : 0;
  if (eventSeq > 0 && eventSeq < state.latestRequestedSeq && nextVis !== 'hidden') {
    api.logSidebarEvent(
      'stale-callback-discarded',
      diagContext({ reason: `state-changed-seq=${eventSeq} < latestRequestedSeq=${state.latestRequestedSeq}` })
    );
    return;
  }
  if (eventSeq > state.latestRequestedSeq) {
    state.latestRequestedSeq = eventSeq;
  }
  if (typeof payload.nativeWidth === 'number' && payload.nativeWidth > 0) {
    state.nativeWidth = Math.round(payload.nativeWidth);
  }

  const wasHidden = isHidden();
  state.visibility = nextVis;

  api.logSidebarEvent(
    'authoritative-state-sync',
    diagContext({ reason: `rust-state=${nextVis}, wasHidden=${wasHidden}, eventSeq=${eventSeq}` })
  );

  if (nextVis === 'hidden') {
    clearPendingNativeCompletion();
    HoverManager.cancelTimer('sidebar-hidden', 'rust-state');
    state.pointerInside = false;
    state.expanded = false;
    desiredExpanded = false;
    lastSyncedExpanded = false;
    setPhase('HIDDEN', 'rust-sidebar-state-changed');
    applyAppearance();
    return;
  }

  const isExp = nextVis === 'expanded';
  const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
  state.requestedTargetWidth = isExp ? expandedWidth : collapsedWidth;

  if (wasHidden) {
    // Freshly shown after being hidden: reset pointer & timer state cleanly
    clearPendingNativeCompletion();
    HoverManager.cancelTimer('sidebar-reshown', 'rust-state');
    state.pointerInside = false;
    state.expanded = isExp;
    desiredExpanded = isExp;
    lastSyncedExpanded = isExp;
    setPhase(isExp ? 'EXPANDED' : 'COLLAPSED', 'reshown-from-hidden');
    applyAppearance();
    return;
  }

  if (isExp && isPinnedOrAlwaysOpen()) {
    HoverManager.cancelTimer('pinned-state-sync', 'rust-state');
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
    const { collapsedWidth, expandedWidth } = getConfiguredDimensions();
    if (isPinnedOrAlwaysOpen()) {
      desiredExpanded = true;
      state.expanded = true;
      lastSyncedExpanded = true;
      state.visibility = 'expanded';
      state.requestedTargetWidth = expandedWidth;
      HoverManager.cancelTimer('pinned-or-autohide-disabled', 'preferences');
      setPhase('EXPANDED', 'pinned-or-autohide-disabled');
    } else if (!state.pointerInside && (state.expanded || desiredExpanded || isCurrentlyWiderThanCollapsed())) {
      state.requestedTargetWidth = collapsedWidth;
      HoverManager.scheduleCollapse('preferences-changed');
    }
  }

  applyAppearance();
  renderSidebarContent();
}

// ============================================================================
// Single Authoritative Hover Event Wiring (DOM + Native GTK3 Wayland)
// ============================================================================

shellEl.addEventListener('mouseenter', (e) => {
  HoverManager.handleEvent({
    kind: 'enter',
    source: 'dom-mouseenter',
    x: e.clientX,
    y: e.clientY,
  });
});

shellEl.addEventListener('pointerenter', (e) => {
  HoverManager.handleEvent({
    kind: 'enter',
    source: 'dom-pointerenter',
    x: e.clientX,
    y: e.clientY,
  });
});

shellEl.addEventListener('pointermove', (e) => {
  HoverManager.handleEvent({
    kind: 'move',
    source: 'dom-pointermove',
    x: e.clientX,
    y: e.clientY,
  });
});

shellEl.addEventListener('mouseleave', (e) => {
  if (e.relatedTarget && shellEl.contains(e.relatedTarget)) return;
  HoverManager.handleEvent({
    kind: 'leave',
    source: 'dom-mouseleave',
    x: e.clientX,
    y: e.clientY,
  });
});

document.documentElement.addEventListener('mouseleave', (e) => {
  HoverManager.handleEvent({
    kind: 'leave',
    source: 'doc-mouseleave',
    x: e.clientX,
    y: e.clientY,
  });
});

// Clicking inside the sidebar keeps it expanded while the user interacts inside it;
// once the pointer leaves, normal auto-hide resumes automatically (unless Pinned).
shellEl.addEventListener('pointerdown', (e) => {
  if (isHidden()) return;
  state.pointerInside = true;
  HoverManager.cancelTimer('pointerdown', 'dom-pointerdown', formatCoords(e.clientX, e.clientY));
  if (!state.expanded || !desiredExpanded) {
    expandSidebar('click-shell');
  }
});

// If focus moves to another window while pointer is already outside, ensure collapse is scheduled
window.addEventListener('blur', () => {
  if (!isHidden() && !state.pointerInside && !isPinnedOrAlwaysOpen()) {
    HoverManager.scheduleCollapse('window-blur');
  }
});

// ============================================================================
// Live Viewport Resize Synchronization (window.resize + ResizeObserver)
// ============================================================================

let lastLoggedViewportW = measureViewportWidth();

function handleViewportResize(source) {
  const vpW = measureViewportWidth();
  const shellW = Math.round(shellEl.getBoundingClientRect().width);
  if (vpW !== lastLoggedViewportW || Math.abs(shellW - vpW) > 2) {
    lastLoggedViewportW = vpW;
    api.logSidebarEvent(
      'viewport-resized',
      diagContext({ source, detail: `shellWidth=${shellW}px` })
    );
    // Keep DOM layout strictly synced to the resized native window without forcing stale width
    if (!isHidden() && state.phase === 'COLLAPSED' && !state.expanded) {
      const { collapsedWidth } = getConfiguredDimensions();
      document.documentElement.style.setProperty('--sidebar-active-width', `${collapsedWidth}px`);
    }
  }
}

window.addEventListener('resize', () => handleViewportResize('window-resize'));

if (typeof ResizeObserver !== 'undefined') {
  const resizeObserver = new ResizeObserver(() => handleViewportResize('resize-observer'));
  resizeObserver.observe(document.documentElement);
  resizeObserver.observe(shellEl);
}

// ============================================================================
// Rail & Panel Interactive Controls
// ============================================================================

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
  const { expandedWidth } = getConfiguredDimensions();
  if (nextPinned) {
    desiredExpanded = true;
    state.expanded = true;
    lastSyncedExpanded = true;
    state.visibility = 'expanded';
    state.requestedTargetWidth = expandedWidth;
    HoverManager.cancelTimer('pinned', 'pin-button');
    setPhase('EXPANDED', 'pin-enabled');
  }
  applyAppearance();
  await api.updatePreferences(state.preferences);
  api.logSidebarEvent('pin-toggled', diagContext({ source: 'pin-button', detail: `pinned=${nextPinned}` }));
  if (!nextPinned && !state.pointerInside && !isPinnedOrAlwaysOpen()) {
    HoverManager.scheduleCollapse('unpinned');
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

// ============================================================================
// Initialization & Authoritative Native Event Subscriptions
// ============================================================================

(async function init() {
  const initialState = await api.getSidebarState();
  if (initialState && typeof initialState === 'object') {
    const vis = ['hidden', 'collapsed', 'expanded'].includes(initialState.visibility)
      ? initialState.visibility
      : 'collapsed';
    state.visibility = vis;
    state.expanded = vis === 'expanded';
    desiredExpanded = state.expanded;
    lastSyncedExpanded = state.expanded;
    state.nativeWidth =
      typeof initialState.nativeWidth === 'number' && initialState.nativeWidth > 0
        ? initialState.nativeWidth
        : typeof initialState.targetWidth === 'number' && initialState.targetWidth > 0
          ? initialState.targetWidth
          : measureViewportWidth() || 44;
    state.requestedTargetWidth =
      typeof initialState.targetWidth === 'number' && initialState.targetWidth > 0
        ? initialState.targetWidth
        : state.nativeWidth;
    if (typeof initialState.seq === 'number') {
      state.latestRequestedSeq = initialState.seq;
      state.lastCompletedSeq = initialState.seq;
    }
    state.phase =
      vis === 'hidden' ? 'HIDDEN' : vis === 'expanded' ? 'EXPANDED' : 'COLLAPSED';
  }

  await refreshData();
  await onAppEvent('notes-changed', refreshData);
  await onAppEvent('preferences-changed', refreshData);
  await onAppEvent('sidebar-state-changed', applyAuthoritativeSidebarState);

  // Native GTK3 Wayland surface crossing events routed through the single HoverManager
  await onAppEvent('sidebar-native-pointer', (payload) => {
    if (typeof payload === 'string') {
      HoverManager.handleEvent({ kind: payload, source: 'gtk-native' });
      return;
    }
    if (payload && typeof payload === 'object' && (payload.kind === 'enter' || payload.kind === 'leave')) {
      HoverManager.handleEvent({
        kind: payload.kind,
        source: 'gtk-native',
        x: typeof payload.x === 'number' ? payload.x : null,
        y: typeof payload.y === 'number' ? payload.y : null,
        nativeWidth: typeof payload.nativeWidth === 'number' ? payload.nativeWidth : null,
        mode: payload.mode ?? null,
        detail: payload.detail ?? null,
      });
    }
  });

  // Authoritative confirmation from Rust/GTK AFTER native resize + edge positioning completes
  await onAppEvent('sidebar-geometry-synced', (info) => {
    if (!info || typeof info !== 'object') return;
    const seq = typeof info.seq === 'number' ? info.seq : 0;
    const isExp = Boolean(info.expanded);
    const actualWidth =
      typeof info.actualWidth === 'number' && info.actualWidth > 0 ? info.actualWidth : null;
    const targetWidth =
      typeof info.targetWidth === 'number' && info.targetWidth > 0 ? info.targetWidth : null;

    finalizeNativeTransition({
      seq,
      expanded: isExp,
      actualWidth,
      targetWidth,
      reason: 'sidebar-geometry-synced',
    });
  });

  // Subscribe to native Tauri window resize events for viewport sync diagnostics
  if (isNativeTauri()) {
    try {
      const currentWin = getCurrentWindow();
      await currentWin.onResized(({ payload }) => {
        const dpr = window.devicePixelRatio || 1;
        const logicalW = payload?.width ? Math.round(payload.width / dpr) : null;
        if (logicalW && logicalW > 0) {
          state.nativeWidth = logicalW;
        }
        handleViewportResize('tauri-onResized');
      });
    } catch {
      // Ignore if Tauri window resize event is unavailable
    }
  }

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

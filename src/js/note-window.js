import { api, onAppEvent, startNativeWindowDrag } from './api.js';
import {
  formatOrdinalDay,
  formatTaskScheduleLabel,
  getEffectiveTaskPeriodKey,
  getResetCountdown,
  hasExplicitTaskSchedule,
  isTaskCompletedForDate,
  isTaskScheduledForDate,
  normalizeDayOfMonth,
  normalizeScheduleDays,
  WEEKDAY_SHORT,
} from './recurrence.js';

const params = new URLSearchParams(window.location.search);
const noteId = params.get('id');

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
    const days = normalizeScheduleDays(draft.days);
    return {
      scheduleDays: days,
      scheduleDayOfMonth: null,
      scheduleRecurrence: null,
      reminderTime,
      reminderEnabled,
    };
  }
  if (draft.mode === 'monthly') {
    const dom = normalizeDayOfMonth(draft.dayOfMonth) ?? 1;
    return {
      scheduleDays: [],
      scheduleDayOfMonth: dom,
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
  note: null,
  tasks: [],
  completions: [],
  preferences: {
    theme: 'light',
    weeklyResetDay: 1,
    windowTransparency: true,
    defaultReminderTime: '09:00',
  },
  filter: 'all', // all | today | pending | completed
  editingTaskId: null,
  editScheduleDraft: emptyScheduleDraft(),
  showDetailsInput: false,
  showAddSchedule: false,
  addScheduleDraft: emptyScheduleDraft(),
  draggedTaskId: null,
  historyStatus: {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    undoCount: 0,
    redoCount: 0,
  },
};

const shellEl = document.getElementById('note-shell');
const titlebarEl = document.getElementById('note-titlebar');
const titleInputEl = document.getElementById('note-title-input');
const bodyContainerEl = document.getElementById('note-body-container');
const styleDrawerEl = document.getElementById('style-drawer');
const undoBtn = document.getElementById('btn-note-undo');
const redoBtn = document.getElementById('btn-note-redo');
const pinTopBtn = document.getElementById('btn-pin-top');
const shadeBtn = document.getElementById('btn-shade');
const shadeIcon = document.getElementById('shade-icon');
const opacitySlider = document.getElementById('opacity-slider');
const opacityWrapper = document.getElementById('opacity-wrapper');

const TEXT_COMMIT_DEBOUNCE_MS = 500;
let contentSaveTimer = null;
let titleSaveTimer = null;
let pendingContentValue = null;
let pendingTitleValue = null;
let historyActionInFlight = false;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

async function refreshHistoryStatus() {
  try {
    const status = await api.getHistoryStatus();
    if (status) {
      state.historyStatus = status;
      syncHistoryButtons();
    }
  } catch (err) {
    console.warn('[note-window] failed to refresh history status:', err);
  }
}

async function flushPendingEdits() {
  if (!state.note) return;

  if (contentSaveTimer) {
    clearTimeout(contentSaveTimer);
    contentSaveTimer = null;
  }
  if (pendingContentValue !== null) {
    const val = pendingContentValue;
    pendingContentValue = null;
    await api.updateNote({ id: state.note.id, content: val });
  }

  if (titleSaveTimer) {
    clearTimeout(titleSaveTimer);
    titleSaveTimer = null;
  }
  if (pendingTitleValue !== null) {
    const val = pendingTitleValue;
    pendingTitleValue = null;
    if (val.trim()) {
      await api.updateNote({ id: state.note.id, title: val.trim() });
    }
  }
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
      await loadNoteData(true);
    }
  } catch (err) {
    console.error('[note-window] undo failed:', err);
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
      await loadNoteData(true);
    }
  } catch (err) {
    console.error('[note-window] redo failed:', err);
  } finally {
    historyActionInFlight = false;
  }
}

function getCompletedTaskIds(now = new Date()) {
  if (!state.note || state.note.kind !== 'checklist') {
    return new Set();
  }
  const set = new Set();
  for (const t of state.tasks) {
    if (
      isTaskCompletedForDate(
        state.note,
        t,
        state.completions,
        state.preferences.weeklyResetDay,
        now
      )
    ) {
      set.add(t.id);
    }
  }
  return set;
}

function renderScheduleEditorHtml(scope, draft) {
  const defaultTime = state.preferences.defaultReminderTime || '09:00';
  const dayOptions = Array.from({ length: 31 }, (_, i) => i + 1)
    .map(
      (d) =>
        `<option value="${d}" ${Number(draft.dayOfMonth) === d ? 'selected' : ''}>${formatOrdinalDay(d)} of every month</option>`
    )
    .join('');

  return `
    <div class="task-schedule-box" data-schedule-scope="${scope}">
      <div class="schedule-mode-row">
        <button type="button" class="sched-mode-btn ${draft.mode === 'none' ? 'active' : ''}" data-sched-scope="${scope}" data-sched-mode="none">No Schedule</button>
        <button type="button" class="sched-mode-btn ${draft.mode === 'weekdays' ? 'active' : ''}" data-sched-scope="${scope}" data-sched-mode="weekdays">Specific Days</button>
        <button type="button" class="sched-mode-btn ${draft.mode === 'monthly' ? 'active' : ''}" data-sched-scope="${scope}" data-sched-mode="monthly">Monthly</button>
      </div>
      ${
        draft.mode === 'weekdays'
          ? `
        <div class="weekday-chip-row">
          ${WEEKDAY_SHORT.map(
            (label, idx) => `
            <button
              type="button"
              class="weekday-chip ${draft.days.includes(idx) ? 'selected' : ''}"
              data-sched-scope="${scope}"
              data-sched-day="${idx}"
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
        <div class="schedule-month-row">
          <select class="schedule-select" data-sched-scope="${scope}" data-sched-dom aria-label="Day of month">
            ${dayOptions}
          </select>
        </div>
      `
          : ''
      }
      <div class="schedule-reminder-row">
        <label class="schedule-time-label">
          <span>Remind at</span>
          <input
            type="time"
            class="schedule-time-input"
            data-sched-scope="${scope}"
            data-sched-time
            value="${escapeHtml(draft.reminderTime || '')}"
            title="Leave blank to use default (${escapeHtml(defaultTime)})"
          />
        </label>
        <label class="schedule-notify-label">
          <input
            type="checkbox"
            data-sched-scope="${scope}"
            data-sched-notify
            ${draft.reminderEnabled !== false ? 'checked' : ''}
          />
          <span>Notify</span>
        </label>
      </div>
    </div>
  `;
}

function applyWindowChrome(forceSyncInputs = false) {
  document.documentElement.setAttribute(
    'data-theme',
    state.preferences.theme === 'dark' ? 'dark' : 'light'
  );
  if (!state.note) return;

  shellEl.setAttribute('data-color', state.note.color || 'butter');
  document.title = state.note.title || 'Sticky Note';

  if (forceSyncInputs || (document.activeElement !== titleInputEl && pendingTitleValue === null)) {
    titleInputEl.value = state.note.title || '';
  }

  pinTopBtn.classList.toggle('active', Boolean(state.note.alwaysOnTop));
  shadeIcon.innerHTML = state.note.isShaded
    ? '<path d="m6 9 6 6 6-6" />'
    : '<path d="m18 15-6-6-6 6" />';

  const useTransparency = Boolean(state.preferences.windowTransparency);
  opacityWrapper.style.display = useTransparency ? 'flex' : 'none';
  shellEl.style.opacity = useTransparency ? String(state.note.opacity ?? 0.97) : '1';
  opacitySlider.value = String(state.note.opacity ?? 0.97);

  document.querySelectorAll('#note-swatches .swatch').forEach((s) => {
    s.classList.toggle('selected', s.getAttribute('data-color') === state.note.color);
  });
}

function renderChecklistBody() {
  const now = new Date();
  const note = state.note;
  const sortedTasks = [...state.tasks].sort((a, b) => a.position - b.position);
  const completedIds = getCompletedTaskIds(now);
  const total = sortedTasks.length;
  const done = sortedTasks.filter((t) => completedIds.has(t.id)).length;
  const pending = total - done;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  const hasAnySchedule = sortedTasks.some((t) => hasExplicitTaskSchedule(t));
  const todayTasks = sortedTasks.filter((t) =>
    isTaskScheduledForDate(note.recurrence, t, now, state.preferences.weeklyResetDay)
  );
  if (state.filter === 'today' && !hasAnySchedule) {
    state.filter = 'all';
  }

  const isRecurring = Boolean(note.recurrence);
  let metaSummaryHtml;
  if (isRecurring) {
    const recLabel =
      note.recurrence === 'weekly'
        ? 'Weekly'
        : note.recurrence === 'monthly'
          ? 'Monthly'
          : 'Daily';
    const countdown = getResetCountdown(note.recurrence, state.preferences.weeklyResetDay, now);
    metaSummaryHtml = `${recLabel} · <strong class="tabular">${done}/${total}</strong> · ${escapeHtml(countdown)}`;
  } else {
    metaSummaryHtml = `Regular Checklist · <strong class="tabular">${done}/${total}</strong>`;
  }

  const visibleTasks = sortedTasks.filter((t) => {
    const isDone = completedIds.has(t.id);
    if (state.filter === 'today') {
      return isTaskScheduledForDate(note.recurrence, t, now, state.preferences.weeklyResetDay);
    }
    if (state.filter === 'pending') return !isDone;
    if (state.filter === 'completed') return isDone;
    return true;
  });

  const tasksHtml =
    visibleTasks.length === 0
      ? `<div class="empty-tasks">${
          total === 0
            ? 'No tasks yet. Add your first task below.'
            : state.filter === 'today'
              ? 'No tasks scheduled for today.'
              : state.filter === 'pending'
                ? isRecurring
                  ? 'All tasks completed for this period.'
                  : 'All tasks completed.'
                : 'No completed tasks yet.'
        }</div>`
      : visibleTasks
          .map((task) => {
            const isDone = completedIds.has(task.id);
            if (state.editingTaskId === task.id) {
              return `
                <div class="task-item" data-task-id="${escapeHtml(task.id)}">
                  <div class="task-edit-box">
                    <input class="task-edit-input" data-edit-title type="text" value="${escapeHtml(task.title)}" />
                    <input class="task-edit-input" data-edit-details type="text" value="${escapeHtml(task.details || '')}" placeholder="Optional details..." />
                    ${renderScheduleEditorHtml('edit', state.editScheduleDraft)}
                    <div class="task-edit-actions">
                      <button type="button" class="btn btn-ghost" style="padding: 3px 7px; font-size: 11px;" data-cancel-edit>Cancel</button>
                      <button type="button" class="btn btn-primary" style="padding: 3px 9px; font-size: 11px;" data-save-edit="${escapeHtml(task.id)}">Save</button>
                    </div>
                  </div>
                </div>
              `;
            }

            const schedLabel = formatTaskScheduleLabel(task);
            const isDueToday =
              hasExplicitTaskSchedule(task) &&
              isTaskScheduledForDate(note.recurrence, task, now, state.preferences.weeklyResetDay);
            const timeLabel = task.reminderTime || '';
            const metaBadges = [];
            if (schedLabel) {
              metaBadges.push(
                `<span class="task-sched-tag ${isDueToday && !isDone ? 'due-today' : ''}">${escapeHtml(schedLabel)}${
                  timeLabel ? ` · ${escapeHtml(timeLabel)}` : ''
                }</span>`
              );
            } else if (timeLabel) {
              metaBadges.push(
                `<span class="task-sched-tag">Remind ${escapeHtml(timeLabel)}</span>`
              );
            }
            if (isDueToday && !isDone) {
              metaBadges.push('<span class="task-today-tag">Today</span>');
            }
            if (task.reminderEnabled === false && (schedLabel || timeLabel)) {
              metaBadges.push('<span class="task-muted-tag">Muted</span>');
            }

            return `
              <div class="task-item" draggable="true" data-task-id="${escapeHtml(task.id)}">
                <span class="task-grip" title="Drag to reorder">⋮⋮</span>
                <button type="button" class="task-check ${isDone ? 'checked' : ''}" data-toggle-task="${escapeHtml(task.id)}" aria-label="Toggle task completion">
                  ${isDone ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}
                </button>
                <div class="task-body">
                  <div class="task-title ${isDone ? 'done' : ''}" data-toggle-task="${escapeHtml(task.id)}">${escapeHtml(task.title)}</div>
                  ${task.details ? `<div class="task-details">${escapeHtml(task.details)}</div>` : ''}
                  ${metaBadges.length > 0 ? `<div class="task-meta-row">${metaBadges.join('')}</div>` : ''}
                </div>
                <div class="task-actions">
                  <button type="button" class="task-mini-btn" data-edit-task="${escapeHtml(task.id)}" title="Edit task & schedule" aria-label="Edit task and schedule">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                  </button>
                  <button type="button" class="task-mini-btn delete" data-delete-task="${escapeHtml(task.id)}" title="Delete task" aria-label="Delete task">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
                  </button>
                </div>
              </div>
            `;
          })
          .join('');

  const addDraftActive =
    state.addScheduleDraft.mode !== 'none' || Boolean(state.addScheduleDraft.reminderTime);

  bodyContainerEl.innerHTML = `
    <div class="note-progress-bar">
      <div class="note-progress-meta">
        <span>${metaSummaryHtml}</span>
        <span class="tabular">${pct}%</span>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width: ${pct}%;"></div></div>
    </div>

    <div class="checklist-filters">
      <div class="filter-pills">
        <button type="button" class="filter-tab ${state.filter === 'all' ? 'active' : ''}" data-filter="all">All (${total})</button>
        ${
          hasAnySchedule
            ? `<button type="button" class="filter-tab ${state.filter === 'today' ? 'active' : ''}" data-filter="today">Today (${todayTasks.length})</button>`
            : ''
        }
        <button type="button" class="filter-tab ${state.filter === 'pending' ? 'active' : ''}" data-filter="pending">Pending (${pending})</button>
        <button type="button" class="filter-tab ${state.filter === 'completed' ? 'active' : ''}" data-filter="completed">Done (${done})</button>
      </div>
    </div>

    <div class="note-content-area">
      <div class="task-list" id="task-list">${tasksHtml}</div>
    </div>

    <form id="add-task-form" class="add-task-form">
      <div class="add-task-row">
        <input id="new-task-title" class="add-task-input" type="text" placeholder="+ Add a task..." aria-label="New task title" />
        <button id="toggle-schedule-btn" type="button" class="text-action ${state.showAddSchedule || addDraftActive ? 'active-link' : ''}" style="font-size: 11px;" title="Set specific days, monthly day, or reminder time">Schedule</button>
        <button id="toggle-details-btn" type="button" class="text-action" style="font-size: 11px;">${state.showDetailsInput ? 'Hide' : '+ Details'}</button>
        <button type="submit" class="btn btn-primary" style="padding: 4px 9px; font-size: 11.5px;">Add</button>
      </div>
      ${
        state.showDetailsInput
          ? '<input id="new-task-details" class="add-details-input" type="text" placeholder="Optional task notes or context..." />'
          : ''
      }
      ${state.showAddSchedule ? renderScheduleEditorHtml('add', state.addScheduleDraft) : ''}
    </form>
  `;

  // Preserve transient typed values when toggling schedule sub-controls
  const preserveInputsAndRender = (focusSelector = null) => {
    const prevAddTitle = bodyContainerEl.querySelector('#new-task-title')?.value ?? '';
    const prevAddDetails = bodyContainerEl.querySelector('#new-task-details')?.value ?? '';
    const prevEditTitle = bodyContainerEl.querySelector('[data-edit-title]')?.value ?? null;
    const prevEditDetails = bodyContainerEl.querySelector('[data-edit-details]')?.value ?? null;

    renderBody();

    const addTitleEl = bodyContainerEl.querySelector('#new-task-title');
    if (addTitleEl) addTitleEl.value = prevAddTitle;
    const addDetailsEl = bodyContainerEl.querySelector('#new-task-details');
    if (addDetailsEl) addDetailsEl.value = prevAddDetails;
    if (prevEditTitle !== null) {
      const editTitleEl = bodyContainerEl.querySelector('[data-edit-title]');
      if (editTitleEl) editTitleEl.value = prevEditTitle;
    }
    if (prevEditDetails !== null) {
      const editDetailsEl = bodyContainerEl.querySelector('[data-edit-details]');
      if (editDetailsEl) editDetailsEl.value = prevEditDetails;
    }
    if (focusSelector) {
      bodyContainerEl.querySelector(focusSelector)?.focus();
    }
  };

  // Bind schedule editor controls for both Add and Edit scopes
  const getDraft = (scope) => (scope === 'edit' ? state.editScheduleDraft : state.addScheduleDraft);

  bodyContainerEl.querySelectorAll('[data-sched-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.getAttribute('data-sched-scope');
      const mode = btn.getAttribute('data-sched-mode');
      const draft = getDraft(scope);
      draft.mode = mode;
      if (mode === 'weekdays' && draft.days.length === 0) {
        draft.days = [new Date().getDay()];
      }
      preserveInputsAndRender();
    });
  });

  bodyContainerEl.querySelectorAll('[data-sched-day]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.getAttribute('data-sched-scope');
      const day = Number(btn.getAttribute('data-sched-day'));
      const draft = getDraft(scope);
      if (draft.days.includes(day)) {
        draft.days = draft.days.filter((d) => d !== day);
      } else {
        draft.days = [...draft.days, day].sort((a, b) => a - b);
      }
      preserveInputsAndRender();
    });
  });

  bodyContainerEl.querySelectorAll('[data-sched-dom]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const scope = sel.getAttribute('data-sched-scope');
      getDraft(scope).dayOfMonth = Number(e.target.value) || 1;
    });
  });

  bodyContainerEl.querySelectorAll('[data-sched-time]').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const scope = inp.getAttribute('data-sched-scope');
      getDraft(scope).reminderTime = e.target.value || '';
    });
  });

  bodyContainerEl.querySelectorAll('[data-sched-notify]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const scope = chk.getAttribute('data-sched-scope');
      getDraft(scope).reminderEnabled = e.target.checked;
    });
  });

  // Filter tabs
  bodyContainerEl.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.getAttribute('data-filter');
      renderBody();
    });
  });

  // Toggle task completion using each task's effective cadence
  bodyContainerEl.querySelectorAll('[data-toggle-task]').forEach((el) => {
    el.addEventListener('click', async () => {
      const taskId = el.getAttribute('data-toggle-task');
      const task = state.tasks.find((t) => t.id === taskId);
      const periodKey =
        getEffectiveTaskPeriodKey(
          state.note.recurrence,
          task,
          new Date(),
          state.preferences.weeklyResetDay
        ) || '';
      await api.toggleTaskCompletion(state.note.id, taskId, periodKey);
      await loadNoteData();
    });
  });

  // Edit task
  bodyContainerEl.querySelectorAll('[data-edit-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const taskId = btn.getAttribute('data-edit-task');
      const task = state.tasks.find((t) => t.id === taskId);
      state.editingTaskId = taskId;
      state.editScheduleDraft = scheduleDraftFromTask(task);
      renderBody();
      bodyContainerEl.querySelector('[data-edit-title]')?.focus();
    });
  });

  const cancelTaskEdit = () => {
    state.editingTaskId = null;
    state.editScheduleDraft = emptyScheduleDraft();
    renderBody();
  };

  const commitTaskEdit = async (taskId) => {
    const titleVal = bodyContainerEl.querySelector('[data-edit-title]')?.value || '';
    const detailsVal = bodyContainerEl.querySelector('[data-edit-details]')?.value || '';
    const schedulePatch = schedulePayloadFromDraft(state.editScheduleDraft);
    state.editingTaskId = null;
    state.editScheduleDraft = emptyScheduleDraft();
    if (titleVal.trim()) {
      await api.updateTask({
        id: taskId,
        title: titleVal.trim(),
        details: detailsVal.trim(),
        ...schedulePatch,
      });
      await loadNoteData();
    } else {
      renderBody();
    }
  };

  bodyContainerEl.querySelector('[data-cancel-edit]')?.addEventListener('click', cancelTaskEdit);

  bodyContainerEl.querySelector('[data-save-edit]')?.addEventListener('click', async (e) => {
    const taskId = e.currentTarget.getAttribute('data-save-edit');
    await commitTaskEdit(taskId);
  });

  bodyContainerEl.querySelectorAll('[data-edit-title], [data-edit-details]').forEach((input) => {
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (state.editingTaskId) await commitTaskEdit(state.editingTaskId);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelTaskEdit();
      }
    });
  });

  // Delete task
  bodyContainerEl.querySelectorAll('[data-delete-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-delete-task');
      await api.deleteTask(taskId);
      await loadNoteData();
    });
  });

  // Drag & drop reordering
  bodyContainerEl.querySelectorAll('.task-item[draggable="true"]').forEach((row) => {
    row.addEventListener('dragstart', () => {
      state.draggedTaskId = row.getAttribute('data-task-id');
      row.style.opacity = '0.45';
    });
    row.addEventListener('dragend', () => {
      state.draggedTaskId = null;
      row.style.opacity = '1';
      bodyContainerEl.querySelectorAll('.task-item').forEach((r) => r.classList.remove('drag-over'));
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over');
    });
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      const targetId = row.getAttribute('data-task-id');
      if (!state.draggedTaskId || state.draggedTaskId === targetId) return;
      const ordered = [...state.tasks]
        .sort((a, b) => a.position - b.position)
        .map((t) => t.id);
      const from = ordered.indexOf(state.draggedTaskId);
      const to = ordered.indexOf(targetId);
      if (from < 0 || to < 0) return;
      ordered.splice(from, 1);
      ordered.splice(to, 0, state.draggedTaskId);
      await api.reorderTasks(state.note.id, ordered);
      await loadNoteData();
    });
  });

  // Add task form toggles
  bodyContainerEl.querySelector('#toggle-details-btn')?.addEventListener('click', () => {
    state.showDetailsInput = !state.showDetailsInput;
    preserveInputsAndRender('#new-task-title');
  });

  bodyContainerEl.querySelector('#toggle-schedule-btn')?.addEventListener('click', () => {
    state.showAddSchedule = !state.showAddSchedule;
    preserveInputsAndRender('#new-task-title');
  });

  bodyContainerEl.querySelector('#add-task-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const titleEl = bodyContainerEl.querySelector('#new-task-title');
    const detailsEl = bodyContainerEl.querySelector('#new-task-details');
    const title = (titleEl?.value || '').trim();
    if (!title) return;
    const schedulePayload = schedulePayloadFromDraft(state.addScheduleDraft);
    await api.createTask({
      noteId: state.note.id,
      title,
      details: (detailsEl?.value || '').trim(),
      ...schedulePayload,
    });
    state.showDetailsInput = false;
    state.showAddSchedule = false;
    state.addScheduleDraft = emptyScheduleDraft();
    await loadNoteData();
  });
}

function renderPlainNoteBody(forceSyncEditor = false) {
  const existing = bodyContainerEl.querySelector('#plain-editor');
  if (existing) {
    if (forceSyncEditor || (document.activeElement !== existing && pendingContentValue === null)) {
      if (existing.value !== (state.note.content || '')) {
        existing.value = state.note.content || '';
      }
    }
    return;
  }

  bodyContainerEl.innerHTML = `
    <textarea id="plain-editor" class="plain-note-editor" placeholder="Write your note..."></textarea>
  `;
  const textarea = bodyContainerEl.querySelector('#plain-editor');
  textarea.value = state.note.content || '';
  textarea.addEventListener('input', () => {
    clearTimeout(contentSaveTimer);
    const val = textarea.value;
    state.note.content = val;
    pendingContentValue = val;
    contentSaveTimer = setTimeout(async () => {
      contentSaveTimer = null;
      const commitVal = pendingContentValue;
      pendingContentValue = null;
      if (commitVal !== null && state.note) {
        await api.updateNote({ id: state.note.id, content: commitVal });
      }
    }, TEXT_COMMIT_DEBOUNCE_MS);
  });
  textarea.addEventListener('blur', () => {
    flushPendingEdits();
  });
}

function renderBody(forceSyncEditor = false) {
  if (!state.note) {
    bodyContainerEl.innerHTML = `<div class="empty-tasks">Note not found.</div>`;
    return;
  }
  if (state.note.isShaded) {
    bodyContainerEl.innerHTML = '';
    return;
  }
  if (state.note.kind === 'checklist') {
    renderChecklistBody();
  } else {
    renderPlainNoteBody(forceSyncEditor);
  }
}

async function loadNoteData(forceSyncInputs = false) {
  const data = await api.getAllData();
  state.preferences = { ...state.preferences, ...(data.preferences || {}) };
  state.note = (data.notes || []).find((n) => n.id === noteId) || (data.notes || [])[0] || null;
  state.tasks = state.note ? (data.tasks || []).filter((t) => t.noteId === state.note.id) : [];
  state.completions = data.completions || [];
  applyWindowChrome(forceSyncInputs);
  renderBody(forceSyncInputs);
}

// Native Window Dragging on title bar
titlebarEl.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (e.target.closest('button') || e.target.closest('input')) return;
  startNativeWindowDrag();
});

// Auto-save note title (grouped debounce transaction)
titleInputEl.addEventListener('input', () => {
  if (!state.note) return;
  clearTimeout(titleSaveTimer);
  const val = titleInputEl.value;
  pendingTitleValue = val;
  titleSaveTimer = setTimeout(async () => {
    titleSaveTimer = null;
    const commitVal = pendingTitleValue;
    pendingTitleValue = null;
    if (commitVal !== null && commitVal.trim() && state.note) {
      await api.updateNote({ id: state.note.id, title: commitVal.trim() });
    }
  }, TEXT_COMMIT_DEBOUNCE_MS);
});

titleInputEl.addEventListener('blur', () => {
  flushPendingEdits();
});

// Undo / Redo buttons
undoBtn?.addEventListener('click', performUndo);
redoBtn?.addEventListener('click', performRedo);

// Keyboard shortcuts: Ctrl+Z (Undo), Ctrl+Y / Ctrl+Shift+Z (Redo)
// Preserves native editing inside transient checklist inputs (#new-task-*, inline edit fields),
// while seamlessly syncing debounced note text/title editors with application Undo/Redo.
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  const isUndo = key === 'z' && !e.shiftKey;
  const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);
  if (!isUndo && !isRedo) return;

  const active = document.activeElement;
  const isNoteEditor = active && (active.id === 'plain-editor' || active.id === 'note-title-input');
  const isTransientInput =
    active &&
    !isNoteEditor &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' ||
      active.isContentEditable);

  if (isTransientInput) {
    return;
  }

  e.preventDefault();
  if (isUndo) {
    performUndo();
  } else {
    performRedo();
  }
});

// Window Controls
pinTopBtn.addEventListener('click', async () => {
  if (!state.note) return;
  await flushPendingEdits();
  await api.toggleNoteAlwaysOnTop(state.note.id);
  await loadNoteData();
});

document.getElementById('btn-style').addEventListener('click', () => {
  styleDrawerEl.classList.toggle('hidden');
});

shadeBtn.addEventListener('click', async () => {
  if (!state.note) return;
  await flushPendingEdits();
  await api.setNoteShaded(state.note.id, !state.note.isShaded);
  await loadNoteData();
});

document.getElementById('btn-hide').addEventListener('click', async () => {
  if (!state.note) return;
  await flushPendingEdits();
  await api.hideNoteWindow(state.note.id);
});

document.querySelectorAll('#note-swatches .swatch').forEach((s) => {
  s.addEventListener('click', async () => {
    if (!state.note) return;
    await flushPendingEdits();
    const color = s.getAttribute('data-color');
    await api.updateNote({ id: state.note.id, color });
    await loadNoteData();
  });
});

opacitySlider.addEventListener('input', () => {
  const val = Number(opacitySlider.value);
  shellEl.style.opacity = String(val);
});

opacitySlider.addEventListener('change', async () => {
  if (!state.note) return;
  await flushPendingEdits();
  await api.updateNote({ id: state.note.id, opacity: Number(opacitySlider.value) });
});

window.addEventListener('beforeunload', () => {
  flushPendingEdits();
});

// Initialize Floating Sticky Note Window
(async function init() {
  await loadNoteData();
  await refreshHistoryStatus();
  await onAppEvent('notes-changed', () => loadNoteData(false));
  await onAppEvent('preferences-changed', () => loadNoteData(false));
  await onAppEvent('history-changed', (status) => {
    if (status && typeof status === 'object') {
      state.historyStatus = status;
      syncHistoryButtons();
    } else {
      refreshHistoryStatus();
    }
  });
  await onAppEvent('history-applied', () => {
    pendingContentValue = null;
    pendingTitleValue = null;
    clearTimeout(contentSaveTimer);
    clearTimeout(titleSaveTimer);
    contentSaveTimer = null;
    titleSaveTimer = null;
    loadNoteData(true);
  });

  // Automatic local midnight rollover check (covers both recurring notes and scheduled tasks)
  let lastDay = new Date().toDateString();
  setInterval(() => {
    const today = new Date().toDateString();
    if (today !== lastDay) {
      lastDay = today;
      if (state.note?.kind === 'checklist') {
        renderBody();
      }
    }
  }, 30_000);
})();

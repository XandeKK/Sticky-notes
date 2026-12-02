import { api, onAppEvent, startNativeWindowDrag } from './api.js';
import { getPeriodKey, getResetCountdown } from './recurrence.js';

const params = new URLSearchParams(window.location.search);
const noteId = params.get('id');

const state = {
  note: null,
  tasks: [],
  completions: [],
  preferences: {
    theme: 'light',
    weeklyResetDay: 1,
    windowTransparency: true,
  },
  filter: 'all', // all | pending | completed
  editingTaskId: null,
  showDetailsInput: false,
  draggedTaskId: null,
};

const shellEl = document.getElementById('note-shell');
const titlebarEl = document.getElementById('note-titlebar');
const titleInputEl = document.getElementById('note-title-input');
const bodyContainerEl = document.getElementById('note-body-container');
const styleDrawerEl = document.getElementById('style-drawer');
const pinTopBtn = document.getElementById('btn-pin-top');
const shadeBtn = document.getElementById('btn-shade');
const shadeIcon = document.getElementById('shade-icon');
const opacitySlider = document.getElementById('opacity-slider');
const opacityWrapper = document.getElementById('opacity-wrapper');

let contentSaveTimer = null;
let titleSaveTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getCompletedTaskIds() {
  if (!state.note || state.note.kind !== 'checklist' || !state.note.recurrence) {
    return new Set();
  }
  const key = getPeriodKey(state.note.recurrence, new Date(), state.preferences.weeklyResetDay);
  const set = new Set();
  for (const c of state.completions) {
    if (c.noteId === state.note.id && c.periodKey === key) set.add(c.taskId);
  }
  return set;
}

function applyWindowChrome() {
  document.documentElement.setAttribute(
    'data-theme',
    state.preferences.theme === 'dark' ? 'dark' : 'light'
  );
  if (!state.note) return;

  shellEl.setAttribute('data-color', state.note.color || 'butter');
  document.title = state.note.title || 'Sticky Note';

  if (document.activeElement !== titleInputEl) {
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
  const note = state.note;
  const sortedTasks = [...state.tasks].sort((a, b) => a.position - b.position);
  const completedIds = getCompletedTaskIds();
  const total = sortedTasks.length;
  const done = sortedTasks.filter((t) => completedIds.has(t.id)).length;
  const pending = total - done;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  const recLabel =
    note.recurrence === 'weekly'
      ? 'Weekly'
      : note.recurrence === 'monthly'
        ? 'Monthly'
        : 'Daily';
  const countdown = getResetCountdown(note.recurrence || 'daily', state.preferences.weeklyResetDay);

  const visibleTasks = sortedTasks.filter((t) => {
    const isDone = completedIds.has(t.id);
    if (state.filter === 'pending') return !isDone;
    if (state.filter === 'completed') return isDone;
    return true;
  });

  const tasksHtml =
    visibleTasks.length === 0
      ? `<div class="empty-tasks">${
          total === 0
            ? 'No tasks yet. Add your first task below.'
            : state.filter === 'pending'
              ? 'All tasks completed for this period.'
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
                    <div class="task-edit-actions">
                      <button type="button" class="btn btn-ghost" style="padding: 3px 7px; font-size: 11px;" data-cancel-edit>Cancel</button>
                      <button type="button" class="btn btn-primary" style="padding: 3px 9px; font-size: 11px;" data-save-edit="${escapeHtml(task.id)}">Save</button>
                    </div>
                  </div>
                </div>
              `;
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
                </div>
                <div class="task-actions">
                  <button type="button" class="task-mini-btn" data-edit-task="${escapeHtml(task.id)}" title="Edit task" aria-label="Edit task">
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

  bodyContainerEl.innerHTML = `
    <div class="note-progress-bar">
      <div class="note-progress-meta">
        <span>${recLabel} · <strong class="tabular">${done}/${total}</strong> · ${escapeHtml(countdown)}</span>
        <span class="tabular">${pct}%</span>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width: ${pct}%;"></div></div>
    </div>

    <div class="checklist-filters">
      <div class="filter-pills">
        <button type="button" class="filter-tab ${state.filter === 'all' ? 'active' : ''}" data-filter="all">All (${total})</button>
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
        <button id="toggle-details-btn" type="button" class="text-action" style="font-size: 11px;">${state.showDetailsInput ? 'Hide' : '+ Details'}</button>
        <button type="submit" class="btn btn-primary" style="padding: 4px 9px; font-size: 11.5px;">Add</button>
      </div>
      ${
        state.showDetailsInput
          ? '<input id="new-task-details" class="add-details-input" type="text" placeholder="Optional task notes or context..." />'
          : ''
      }
    </form>
  `;

  // Filter tabs
  bodyContainerEl.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.getAttribute('data-filter');
      renderBody();
    });
  });

  // Toggle task completion for current local period
  bodyContainerEl.querySelectorAll('[data-toggle-task]').forEach((el) => {
    el.addEventListener('click', async () => {
      const taskId = el.getAttribute('data-toggle-task');
      const periodKey = getPeriodKey(
        state.note.recurrence || 'daily',
        new Date(),
        state.preferences.weeklyResetDay
      );
      await api.toggleTaskCompletion(state.note.id, taskId, periodKey);
      await loadNoteData();
    });
  });

  // Edit task
  bodyContainerEl.querySelectorAll('[data-edit-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingTaskId = btn.getAttribute('data-edit-task');
      renderBody();
      bodyContainerEl.querySelector('[data-edit-title]')?.focus();
    });
  });

  bodyContainerEl.querySelector('[data-cancel-edit]')?.addEventListener('click', () => {
    state.editingTaskId = null;
    renderBody();
  });

  bodyContainerEl.querySelector('[data-save-edit]')?.addEventListener('click', async (e) => {
    const taskId = e.currentTarget.getAttribute('data-save-edit');
    const titleVal = bodyContainerEl.querySelector('[data-edit-title]')?.value || '';
    const detailsVal = bodyContainerEl.querySelector('[data-edit-details]')?.value || '';
    state.editingTaskId = null;
    if (titleVal.trim()) {
      await api.updateTask({ id: taskId, title: titleVal.trim(), details: detailsVal.trim() });
      await loadNoteData();
    } else {
      renderBody();
    }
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

  // Add task form
  bodyContainerEl.querySelector('#toggle-details-btn')?.addEventListener('click', () => {
    state.showDetailsInput = !state.showDetailsInput;
    const prevTitle = bodyContainerEl.querySelector('#new-task-title')?.value || '';
    renderBody();
    const input = bodyContainerEl.querySelector('#new-task-title');
    if (input) {
      input.value = prevTitle;
      input.focus();
    }
  });

  bodyContainerEl.querySelector('#add-task-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const titleEl = bodyContainerEl.querySelector('#new-task-title');
    const detailsEl = bodyContainerEl.querySelector('#new-task-details');
    const title = (titleEl?.value || '').trim();
    if (!title) return;
    await api.createTask({
      noteId: state.note.id,
      title,
      details: (detailsEl?.value || '').trim(),
    });
    state.showDetailsInput = false;
    await loadNoteData();
  });
}

function renderPlainNoteBody() {
  const existing = bodyContainerEl.querySelector('#plain-editor');
  if (existing && document.activeElement === existing) return;

  bodyContainerEl.innerHTML = `
    <textarea id="plain-editor" class="plain-note-editor" placeholder="Write your note..."></textarea>
  `;
  const textarea = bodyContainerEl.querySelector('#plain-editor');
  textarea.value = state.note.content || '';
  textarea.addEventListener('input', () => {
    clearTimeout(contentSaveTimer);
    const val = textarea.value;
    state.note.content = val;
    contentSaveTimer = setTimeout(() => {
      api.updateNote({ id: state.note.id, content: val });
    }, 250);
  });
}

function renderBody() {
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
    renderPlainNoteBody();
  }
}

async function loadNoteData() {
  const data = await api.getAllData();
  state.preferences = { ...state.preferences, ...(data.preferences || {}) };
  state.note = (data.notes || []).find((n) => n.id === noteId) || (data.notes || [])[0] || null;
  state.tasks = state.note ? (data.tasks || []).filter((t) => t.noteId === state.note.id) : [];
  state.completions = data.completions || [];
  applyWindowChrome();
  renderBody();
}

// Native Window Dragging on title bar
titlebarEl.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (e.target.closest('button') || e.target.closest('input')) return;
  startNativeWindowDrag();
});

// Auto-save note title
titleInputEl.addEventListener('input', () => {
  if (!state.note) return;
  clearTimeout(titleSaveTimer);
  const val = titleInputEl.value;
  titleSaveTimer = setTimeout(() => {
    if (val.trim()) api.updateNote({ id: state.note.id, title: val.trim() });
  }, 300);
});

// Window Controls
pinTopBtn.addEventListener('click', async () => {
  if (!state.note) return;
  await api.toggleNoteAlwaysOnTop(state.note.id);
  await loadNoteData();
});

document.getElementById('btn-style').addEventListener('click', () => {
  styleDrawerEl.classList.toggle('hidden');
});

shadeBtn.addEventListener('click', async () => {
  if (!state.note) return;
  await api.setNoteShaded(state.note.id, !state.note.isShaded);
  await loadNoteData();
});

document.getElementById('btn-hide').addEventListener('click', async () => {
  if (!state.note) return;
  await api.hideNoteWindow(state.note.id);
});

document.querySelectorAll('#note-swatches .swatch').forEach((s) => {
  s.addEventListener('click', async () => {
    if (!state.note) return;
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
  await api.updateNote({ id: state.note.id, opacity: Number(opacitySlider.value) });
});

// Initialize Floating Sticky Note Window
(async function init() {
  await loadNoteData();
  await onAppEvent('notes-changed', loadNoteData);
  await onAppEvent('preferences-changed', loadNoteData);

  // Automatic local midnight rollover check
  let lastDay = new Date().toDateString();
  setInterval(() => {
    const today = new Date().toDateString();
    if (today !== lastDay) {
      lastDay = today;
      renderBody();
    }
  }, 30_000);
})();

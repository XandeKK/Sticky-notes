import React, { useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  GripVertical,
  Layers,
  MoreHorizontal,
  Pin,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { NoteColor, RecurrenceType, StickyNote, TaskItem } from '../types/notes';
import { NOTE_COLOR_LIST, NOTE_COLORS } from '../utils/theme';
import { getResetCountdown } from '../utils/recurrence';
import { NoteIcon } from './NoteIcon';

type TaskFilter = 'all' | 'pending' | 'completed';

interface ChecklistCardProps {
  note: StickyNote;
  tasks: TaskItem[];
  completedTaskIds: Set<string>;
  weeklyResetDay: number;
  now: Date;
  compact?: boolean;
  onUpdateNote: (noteId: string, patch: Partial<StickyNote>) => void;
  onDeleteNote: (noteId: string) => void;
  onAddTask: (noteId: string, title: string, details: string) => void;
  onUpdateTask: (taskId: string, patch: Partial<Pick<TaskItem, 'title' | 'details'>>) => void;
  onDeleteTask: (taskId: string) => void;
  onToggleTask: (note: StickyNote, task: TaskItem) => void;
  onReorderTasks: (noteId: string, orderedTaskIds: string[]) => void;
  onOpenFloating?: (noteId: string) => void;
}

export function ChecklistCard({
  note,
  tasks,
  completedTaskIds,
  weeklyResetDay,
  now,
  compact = false,
  onUpdateNote,
  onDeleteNote,
  onAddTask,
  onUpdateTask,
  onDeleteTask,
  onToggleTask,
  onReorderTasks,
  onOpenFloating,
}: ChecklistCardProps) {
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDetails, setNewTaskDetails] = useState('');
  const [showDetailsInput, setShowDetailsInput] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDetails, setEditDetails] = useState('');
  const [expandedTaskIds, setExpandedTaskIds] = useState<Set<string>>(new Set());
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(note.title);
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dragOverTaskId, setDragOverTaskId] = useState<string | null>(null);

  const colorToken = NOTE_COLORS[note.color] ?? NOTE_COLORS.paper;
  const sortedTasks = [...tasks].sort((a, b) => a.position - b.position);
  const totalCount = sortedTasks.length;
  const completedCount = sortedTasks.filter((t) => completedTaskIds.has(t.id)).length;
  const pendingCount = totalCount - completedCount;
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const filteredTasks = sortedTasks.filter((t) => {
    const isDone = completedTaskIds.has(t.id);
    if (filter === 'pending') return !isDone;
    if (filter === 'completed') return isDone;
    return true;
  });

  const recurrenceLabel =
    note.recurrence === 'daily'
      ? 'Daily'
      : note.recurrence === 'weekly'
        ? 'Weekly'
        : 'Monthly';

  const resetLabel = note.recurrence
    ? getResetCountdown(note.recurrence, weeklyResetDay, now)
    : '';

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTaskTitle.trim();
    if (!trimmed) return;
    onAddTask(note.id, trimmed, newTaskDetails.trim());
    setNewTaskTitle('');
    setNewTaskDetails('');
    setShowDetailsInput(false);
  };

  const beginEditTask = (task: TaskItem) => {
    setEditingTaskId(task.id);
    setEditTitle(task.title);
    setEditDetails(task.details);
  };

  const commitEditTask = (taskId: string) => {
    const trimmed = editTitle.trim();
    if (trimmed) {
      onUpdateTask(taskId, { title: trimmed, details: editDetails.trim() });
    }
    setEditingTaskId(null);
  };

  const commitTitleEdit = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== note.title) {
      onUpdateNote(note.id, { title: trimmed });
    } else {
      setTitleDraft(note.title);
    }
    setEditingTitle(false);
  };

  const toggleExpand = (taskId: string) => {
    setExpandedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const handleDropOnTask = (targetTaskId: string) => {
    if (!draggedTaskId || draggedTaskId === targetTaskId) {
      setDraggedTaskId(null);
      setDragOverTaskId(null);
      return;
    }
    const ids = sortedTasks.map((t) => t.id);
    const fromIdx = ids.indexOf(draggedTaskId);
    const toIdx = ids.indexOf(targetTaskId);
    if (fromIdx === -1 || toIdx === -1) return;
    ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, draggedTaskId);
    onReorderTasks(note.id, ids);
    setDraggedTaskId(null);
    setDragOverTaskId(null);
  };

  const moveTaskStep = (taskId: string, delta: -1 | 1) => {
    const ids = sortedTasks.map((t) => t.id);
    const idx = ids.indexOf(taskId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    [ids[idx], ids[targetIdx]] = [ids[targetIdx], ids[idx]];
    onReorderTasks(note.id, ids);
  };

  return (
    <article
      className={`flex flex-col rounded-xl border ${colorToken.surface} ${colorToken.border} transition-shadow duration-150 ${
        compact ? 'h-full border-0 rounded-none bg-transparent' : 'shadow-xs hover:shadow-sm'
      }`}
    >
      {/* Card Header (omitted in compact floating mode since FloatingWindow draws native title bar) */}
      {!compact && (
        <div className={`px-4 pt-4 pb-3 border-b ${colorToken.border} rounded-t-xl`}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <span className={`shrink-0 ${colorToken.accentText}`}>
                <NoteIcon icon={note.icon} className="w-4 h-4" />
              </span>
              {editingTitle ? (
                <input
                  type="text"
                  autoFocus
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitTitleEdit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitTitleEdit();
                    if (e.key === 'Escape') {
                      setTitleDraft(note.title);
                      setEditingTitle(false);
                    }
                  }}
                  className="w-full text-[15px] font-semibold bg-white/80 dark:bg-slate-900/60 px-2 py-0.5 rounded border border-blue-500 text-slate-900 dark:text-slate-100 focus:outline-none"
                />
              ) : (
                <h3
                  onDoubleClick={() => {
                    setTitleDraft(note.title);
                    setEditingTitle(true);
                  }}
                  title="Double-click to rename"
                  className="text-[15px] font-semibold text-slate-900 dark:text-slate-100 truncate cursor-text"
                >
                  {note.title}
                </h3>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0 relative">
              <button
                type="button"
                onClick={() => onUpdateNote(note.id, { pinned: !note.pinned })}
                title={note.pinned ? 'Unpin note' : 'Pin note'}
                aria-label={note.pinned ? 'Unpin note' : 'Pin note'}
                className={`p-1.5 rounded-md transition-colors ${
                  note.pinned
                    ? 'text-slate-900 dark:text-slate-100 bg-black/5 dark:bg-white/10'
                    : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5'
                }`}
              >
                <Pin className="w-3.5 h-3.5" />
              </button>

              {onOpenFloating && !note.archived && (
                <button
                  type="button"
                  onClick={() => onOpenFloating(note.id)}
                  title="Open on Floating Desktop"
                  aria-label="Open on Floating Desktop"
                  className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
                >
                  <Layers className="w-3.5 h-3.5" />
                </button>
              )}

              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                aria-label="Checklist options"
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {menuOpen && (
                <>
                  <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
                  <div className="absolute right-0 top-8 z-30 w-52 rounded-lg bg-white dark:bg-[#191E2A] border border-[#E3E6EC] dark:border-[#2A3242] shadow-lg p-2 flex flex-col gap-1.5">
                    <div className="px-2 pt-1 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                      Color theme
                    </div>
                    <div className="flex items-center gap-1.5 px-2 pb-1">
                      {NOTE_COLOR_LIST.map((c: NoteColor) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => {
                            onUpdateNote(note.id, { color: c });
                            setMenuOpen(false);
                          }}
                          title={NOTE_COLORS[c].label}
                          className={`w-5 h-5 rounded-full border ${
                            note.color === c
                              ? 'ring-2 ring-slate-900 dark:ring-slate-100 ring-offset-1 dark:ring-offset-[#191E2A]'
                              : 'border-slate-300 dark:border-slate-600'
                          }`}
                          style={{ backgroundColor: NOTE_COLORS[c].swatch }}
                        />
                      ))}
                    </div>

                    <div className="px-2 pt-1 border-t border-slate-100 dark:border-slate-800 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                      Recurrence
                    </div>
                    <div className="grid grid-cols-3 gap-1 px-1 pb-1">
                      {(['daily', 'weekly', 'monthly'] as RecurrenceType[]).map((rec) => (
                        <button
                          key={rec}
                          type="button"
                          onClick={() => {
                            onUpdateNote(note.id, { recurrence: rec });
                            setMenuOpen(false);
                          }}
                          className={`py-1 rounded text-[11px] font-medium capitalize transition-colors ${
                            note.recurrence === rec
                              ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          {rec}
                        </button>
                      ))}
                    </div>

                    <div className="border-t border-slate-100 dark:border-slate-800 pt-1 flex flex-col gap-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setTitleDraft(note.title);
                          setEditingTitle(true);
                          setMenuOpen(false);
                        }}
                        className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Rename checklist</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onUpdateNote(note.id, { archived: !note.archived });
                          setMenuOpen(false);
                        }}
                        className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        {note.archived ? (
                          <>
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Restore from archive</span>
                          </>
                        ) : (
                          <>
                            <Archive className="w-3.5 h-3.5" />
                            <span>Archive checklist</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          onDeleteNote(note.id);
                        }}
                        className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete permanently</span>
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Clean unboxed metadata row */}
          <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <div className="flex items-center gap-1.5 truncate">
              <span className="font-medium text-slate-700 dark:text-slate-300">{recurrenceLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {completedCount}/{totalCount} done
              </span>
              {resetLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{resetLabel}</span>
                </>
              )}
            </div>
            <span className="font-mono tabular-nums text-[11.5px] font-medium text-slate-700 dark:text-slate-300 shrink-0">
              {progressPct}%
            </span>
          </div>

          {/* Progress bar */}
          <div className={`mt-2.5 h-1.5 w-full rounded-full overflow-hidden ${colorToken.progressTrack}`}>
            <div
              className={`h-full rounded-full transition-[width] duration-200 ease-out ${colorToken.progressFill}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Compact progress strip for floating desktop windows */}
      {compact && (
        <div className="px-3.5 pt-2.5 pb-2 border-b border-black/5 dark:border-white/5 shrink-0">
          <div className="flex items-center justify-between text-[11.5px] text-slate-500 dark:text-slate-400 mb-1.5">
            <span>
              {recurrenceLabel} · <span className="font-mono tabular-nums">{completedCount}/{totalCount}</span>
            </span>
            <span className="font-mono tabular-nums">{progressPct}%</span>
          </div>
          <div className={`h-1 w-full rounded-full overflow-hidden ${colorToken.progressTrack}`}>
            <div
              className={`h-full rounded-full transition-[width] duration-200 ease-out ${colorToken.progressFill}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Filter Tabs: All / Pending / Completed */}
      <div className={`flex items-center justify-between gap-2 ${compact ? 'px-3.5 pt-2 pb-1' : 'px-4 pt-3 pb-1.5'} shrink-0`}>
        <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md bg-black/[0.04] dark:bg-white/[0.05]">
          {(
            [
              { id: 'all', label: `All (${totalCount})` },
              { id: 'pending', label: `Pending (${pendingCount})` },
              { id: 'completed', label: `Done (${completedCount})` },
            ] as { id: TaskFilter; label: string }[]
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors whitespace-nowrap tabular-nums ${
                filter === tab.id
                  ? 'bg-white dark:bg-[#232937] text-slate-900 dark:text-slate-100 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Task List */}
      <div className={`flex-1 overflow-y-auto note-scroll ${compact ? 'px-2.5 py-1.5' : 'px-3 py-2'} flex flex-col gap-1`}>
        {filteredTasks.length === 0 ? (
          <div className="py-6 px-3 text-center text-xs text-slate-400 dark:text-slate-500">
            {totalCount === 0
              ? 'No tasks yet. Add your first recurring task below.'
              : filter === 'pending'
                ? 'All tasks completed for this period.'
                : 'No completed tasks yet in this period.'}
          </div>
        ) : (
          filteredTasks.map((task) => {
            const isCompleted = completedTaskIds.has(task.id);
            const isEditing = editingTaskId === task.id;
            const isExpanded = expandedTaskIds.has(task.id);
            const isDropTarget = dragOverTaskId === task.id && draggedTaskId !== task.id;

            return (
              <div
                key={task.id}
                draggable={!isEditing}
                onDragStart={() => setDraggedTaskId(task.id)}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverTaskId !== task.id) setDragOverTaskId(task.id);
                }}
                onDragLeave={() => {
                  if (dragOverTaskId === task.id) setDragOverTaskId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropOnTask(task.id);
                }}
                onDragEnd={() => {
                  setDraggedTaskId(null);
                  setDragOverTaskId(null);
                }}
                className={`group rounded-lg px-2 py-1.5 transition-colors ${
                  isDropTarget
                    ? 'ring-2 ring-blue-500/60 bg-blue-50/40 dark:bg-blue-950/30'
                    : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.04]'
                } ${draggedTaskId === task.id ? 'opacity-45' : ''}`}
              >
                {isEditing ? (
                  <div className="flex flex-col gap-1.5 py-0.5">
                    <input
                      type="text"
                      autoFocus
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEditTask(task.id);
                        if (e.key === 'Escape') setEditingTaskId(null);
                      }}
                      className="w-full px-2.5 py-1 text-xs rounded bg-white dark:bg-[#0E1219] border border-blue-500 text-slate-900 dark:text-slate-100 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={editDetails}
                      onChange={(e) => setEditDetails(e.target.value)}
                      placeholder="Optional task details or notes..."
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEditTask(task.id);
                        if (e.key === 'Escape') setEditingTaskId(null);
                      }}
                      className="w-full px-2.5 py-1 text-[11.5px] rounded bg-white dark:bg-[#0E1219] border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 focus:outline-none"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingTaskId(null)}
                        className="px-2 py-0.5 text-[11px] rounded text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => commitEditTask(task.id)}
                        className="px-2.5 py-0.5 text-[11px] font-medium rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <span
                      className="mt-0.5 text-slate-300 dark:text-slate-600 opacity-0 group-hover:opacity-100 cursor-grab active:cursor-grabbing shrink-0 transition-opacity"
                      title="Drag to reorder"
                    >
                      <GripVertical className="w-3.5 h-3.5" />
                    </span>

                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isCompleted}
                      aria-label={`Mark "${task.title}" as ${isCompleted ? 'incomplete' : 'completed'}`}
                      onClick={() => onToggleTask(note, task)}
                      className={`mt-0.5 w-4 h-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                        isCompleted
                          ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-950'
                          : 'border-slate-400/70 dark:border-slate-500 bg-white/60 dark:bg-transparent hover:border-slate-700 dark:hover:border-slate-300'
                      }`}
                    >
                      {isCompleted && <Check className="w-3 h-3 stroke-[2.75]" />}
                    </button>

                    <div className="flex-1 min-w-0">
                      <button
                        type="button"
                        onClick={() => onToggleTask(note, task)}
                        className={`text-left text-[13.5px] leading-snug break-words w-full ${
                          isCompleted
                            ? 'line-through text-slate-400 dark:text-slate-500'
                            : 'text-slate-800 dark:text-slate-100'
                        }`}
                      >
                        {task.title}
                      </button>
                      {task.details && (isExpanded || !compact) && (
                        <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500 dark:text-slate-400 break-words">
                          {task.details}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
                      {task.details && compact && (
                        <button
                          type="button"
                          onClick={() => toggleExpand(task.id)}
                          aria-label={isExpanded ? 'Hide details' : 'Show details'}
                          className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                        </button>
                      )}
                      {filter === 'all' && (
                        <>
                          <button
                            type="button"
                            onClick={() => moveTaskStep(task.id, -1)}
                            title="Move up"
                            aria-label="Move task up"
                            className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                          >
                            <ChevronUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveTaskStep(task.id, 1)}
                            title="Move down"
                            aria-label="Move task down"
                            className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                          >
                            <ChevronDown className="w-3 h-3" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => beginEditTask(task)}
                        title="Edit task"
                        aria-label="Edit task"
                        className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        <Edit3 className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteTask(task.id)}
                        title="Delete task"
                        aria-label="Delete task"
                        className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Add Task Bar */}
      {!note.archived && (
        <form
          onSubmit={handleAddSubmit}
          className={`${compact ? 'px-3 py-2' : 'px-4 py-3'} border-t border-black/[0.06] dark:border-white/[0.06] shrink-0`}
        >
          <div className="flex items-center gap-2">
            <Plus className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            <input
              type="text"
              value={newTaskTitle}
              onChange={(e) => setNewTaskTitle(e.target.value)}
              placeholder="Add a task..."
              aria-label={`Add task to ${note.title}`}
              className="flex-1 min-w-0 bg-transparent text-[13px] text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none"
            />
            {newTaskTitle.trim() && (
              <>
                <button
                  type="button"
                  onClick={() => setShowDetailsInput((v) => !v)}
                  className="text-[11px] text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 whitespace-nowrap"
                >
                  {showDetailsInput ? 'Hide note' : '+ Details'}
                </button>
                <button
                  type="submit"
                  className="px-2.5 py-1 rounded-md text-[11.5px] font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950 hover:opacity-90 transition-opacity whitespace-nowrap"
                >
                  Add
                </button>
              </>
            )}
          </div>
          {showDetailsInput && newTaskTitle.trim() && (
            <input
              type="text"
              value={newTaskDetails}
              onChange={(e) => setNewTaskDetails(e.target.value)}
              placeholder="Optional description or context..."
              className="mt-2 w-full px-2.5 py-1.5 text-xs rounded-md bg-white/70 dark:bg-black/20 border border-black/10 dark:border-white/10 text-slate-700 dark:text-slate-200 placeholder:text-slate-400 focus:outline-none focus:border-blue-500"
            />
          )}
        </form>
      )}
    </article>
  );
}

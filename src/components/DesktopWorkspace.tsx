import React, { useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Grid2X2,
  Palette,
  Pin,
  Plus,
} from 'lucide-react';
import { NoteColor, StickyNote, TaskItem } from '../types/notes';
import { NOTE_COLOR_LIST, NOTE_COLORS } from '../utils/theme';
import { ChecklistCard } from './ChecklistCard';
import { TextNoteCard } from './TextNoteCard';
import { NoteIcon } from './NoteIcon';

interface DesktopWorkspaceProps {
  notes: StickyNote[];
  tasks: TaskItem[];
  completedTaskIdsByNote: Map<string, Set<string>>;
  weeklyResetDay: number;
  now: Date;
  windowTransparency: boolean;
  onUpdateNote: (noteId: string, patch: Partial<StickyNote>) => void;
  onDeleteNote: (noteId: string) => void;
  onAddTask: (noteId: string, title: string, details: string) => void;
  onUpdateTask: (taskId: string, patch: Partial<Pick<TaskItem, 'title' | 'details'>>) => void;
  onDeleteTask: (taskId: string) => void;
  onToggleTask: (note: StickyNote, task: TaskItem) => void;
  onReorderTasks: (noteId: string, orderedTaskIds: string[]) => void;
  onBringToFront: (noteId: string) => void;
  onArrangeGrid: () => void;
  onShowAllHidden: () => void;
  onOpenCreate: (kind: 'text' | 'checklist') => void;
}

interface DragSession {
  noteId: string;
  mode: 'move' | 'resize';
  startPointerX: number;
  startPointerY: number;
  origX: number;
  origY: number;
  origW: number;
  origH: number;
}

export function DesktopWorkspace({
  notes,
  tasks,
  completedTaskIdsByNote,
  weeklyResetDay,
  now,
  windowTransparency,
  onUpdateNote,
  onDeleteNote,
  onAddTask,
  onUpdateTask,
  onDeleteTask,
  onToggleTask,
  onReorderTasks,
  onBringToFront,
  onArrangeGrid,
  onShowAllHidden,
  onOpenCreate,
}: DesktopWorkspaceProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const [liveRect, setLiveRect] = useState<{
    noteId: string;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [openColorNoteId, setOpenColorNoteId] = useState<string | null>(null);

  const visibleNotes = notes.filter((n) => !n.archived && !n.geometry.isHidden);
  const hiddenNotes = notes.filter((n) => !n.archived && n.geometry.isHidden);

  const startPointerInteraction = (
    e: React.PointerEvent,
    note: StickyNote,
    mode: 'move' | 'resize'
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onBringToFront(note.id);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragSession({
      noteId: note.id,
      mode,
      startPointerX: e.clientX,
      startPointerY: e.clientY,
      origX: note.geometry.x,
      origY: note.geometry.y,
      origW: note.geometry.width,
      origH: note.geometry.height,
    });
    setLiveRect({
      noteId: note.id,
      x: note.geometry.x,
      y: note.geometry.y,
      width: note.geometry.width,
      height: note.geometry.height,
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragSession) return;
    const dx = e.clientX - dragSession.startPointerX;
    const dy = e.clientY - dragSession.startPointerY;

    if (dragSession.mode === 'move') {
      const nextX = Math.max(8, Math.round(dragSession.origX + dx));
      const nextY = Math.max(8, Math.round(dragSession.origY + dy));
      setLiveRect({
        noteId: dragSession.noteId,
        x: nextX,
        y: nextY,
        width: dragSession.origW,
        height: dragSession.origH,
      });
    } else {
      const nextW = Math.max(250, Math.min(680, Math.round(dragSession.origW + dx)));
      const nextH = Math.max(190, Math.min(720, Math.round(dragSession.origH + dy)));
      setLiveRect({
        noteId: dragSession.noteId,
        x: dragSession.origX,
        y: dragSession.origY,
        width: nextW,
        height: nextH,
      });
    }
  };

  const handlePointerUp = () => {
    if (!dragSession || !liveRect) {
      setDragSession(null);
      setLiveRect(null);
      return;
    }
    const target = notes.find((n) => n.id === dragSession.noteId);
    if (target) {
      onUpdateNote(target.id, {
        geometry: {
          ...target.geometry,
          x: liveRect.x,
          y: liveRect.y,
          width: liveRect.width,
          height: liveRect.height,
        },
      });
    }
    setDragSession(null);
    setLiveRect(null);
  };

  return (
    <div className="h-full flex flex-col">
      {/* Compact Desktop Controls Bar */}
      <div className="px-6 py-2.5 border-b border-[#E3E6EC] dark:border-[#1E2430] bg-white/80 dark:bg-[#11151D]/80 backdrop-blur-sm flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 truncate">
          <span className="font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
            {visibleNotes.length} floating {visibleNotes.length === 1 ? 'window' : 'windows'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="truncate">
            Drag title bars to move, drag bottom-right corner to resize, pin to keep always on top
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hiddenNotes.length > 0 && (
            <button
              type="button"
              onClick={onShowAllHidden}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 border border-[#D8DCE3] dark:border-[#272F3E] hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Restore {hiddenNotes.length} hidden</span>
            </button>
          )}
          <button
            type="button"
            onClick={onArrangeGrid}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 border border-[#D8DCE3] dark:border-[#272F3E] hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            <Grid2X2 className="w-3.5 h-3.5" />
            <span>Tidy layout</span>
          </button>
        </div>
      </div>

      {/* Interactive Linux Desktop Surface */}
      <div
        ref={canvasRef}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        className="relative flex-1 overflow-auto desktop-canvas-grid bg-[#F3F5F8] dark:bg-[#0B0E13] min-h-[560px]"
      >
        <div className="relative min-w-[1120px] min-h-[760px] w-full h-full">
          {visibleNotes.length === 0 ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center p-8 text-center">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                No sticky notes currently visible on the desktop
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-sm">
                Create a new floating sticky note or restore any hidden notes from the system tray.
              </p>
              <div className="mt-4 flex items-center gap-2.5">
                {hiddenNotes.length > 0 && (
                  <button
                    type="button"
                    onClick={onShowAllHidden}
                    className="px-3.5 py-2 rounded-lg text-xs font-medium border border-[#D8DCE3] dark:border-[#293141] bg-white dark:bg-[#151922] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    Restore hidden notes ({hiddenNotes.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onOpenCreate('checklist')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950 hover:opacity-90 transition-opacity"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New Checklist</span>
                </button>
              </div>
            </div>
          ) : (
            visibleNotes.map((note) => {
              const colorToken = NOTE_COLORS[note.color] ?? NOTE_COLORS.paper;
              const activeRect =
                liveRect && liveRect.noteId === note.id
                  ? liveRect
                  : {
                      x: note.geometry.x,
                      y: note.geometry.y,
                      width: note.geometry.width,
                      height: note.geometry.height,
                    };

              // Always-on-top windows sit in a dedicated higher z-layer (100+)
              const computedZ = (note.geometry.alwaysOnTop ? 100 : 10) + (note.geometry.zIndex % 80);
              const noteTasks = tasks.filter((t) => t.noteId === note.id);
              const completedIds = completedTaskIdsByNote.get(note.id) ?? new Set<string>();
              const effectiveOpacity = windowTransparency ? note.geometry.opacity : 1;

              return (
                <section
                  key={note.id}
                  onPointerDown={() => onBringToFront(note.id)}
                  style={{
                    transform: `translate3d(${activeRect.x}px, ${activeRect.y}px, 0)`,
                    width: activeRect.width,
                    height: note.geometry.isMinimized ? 'auto' : activeRect.height,
                    zIndex: computedZ,
                    opacity: effectiveOpacity,
                  }}
                  className={`absolute top-0 left-0 flex flex-col rounded-xl border ${colorToken.surface} ${colorToken.border} shadow-[0_12px_30px_-12px_rgba(15,23,42,0.22)] dark:shadow-[0_16px_36px_-12px_rgba(0,0,0,0.65)] backdrop-blur-md overflow-hidden select-none`}
                >
                  {/* Native-Style Floating Window Title Bar */}
                  <div
                    onPointerDown={(e) => startPointerInteraction(e, note, 'move')}
                    className={`px-3 py-2 ${colorToken.headerBg} border-b ${colorToken.border} flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing shrink-0`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className={`shrink-0 ${colorToken.accentText}`}>
                        <NoteIcon icon={note.icon} className="w-3.5 h-3.5" />
                      </span>
                      <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {note.title}
                      </span>
                      {note.geometry.alwaysOnTop && (
                        <span className="text-[10.5px] text-slate-400 dark:text-slate-500 whitespace-nowrap shrink-0">
                          · On top
                        </span>
                      )}
                    </div>

                    {/* Window Action Controls */}
                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          onUpdateNote(note.id, {
                            geometry: {
                              ...note.geometry,
                              alwaysOnTop: !note.geometry.alwaysOnTop,
                            },
                          })
                        }
                        title={
                          note.geometry.alwaysOnTop
                            ? 'Disable always on top'
                            : 'Keep always on top'
                        }
                        aria-label="Toggle always on top"
                        className={`p-1 rounded transition-colors ${
                          note.geometry.alwaysOnTop
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                            : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10'
                        }`}
                      >
                        <Pin className="w-3 h-3" />
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setOpenColorNoteId((curr) => (curr === note.id ? null : note.id))
                        }
                        title="Change note color or opacity"
                        aria-label="Change note color or opacity"
                        className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                      >
                        <Palette className="w-3 h-3" />
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          onUpdateNote(note.id, {
                            geometry: {
                              ...note.geometry,
                              isMinimized: !note.geometry.isMinimized,
                            },
                          })
                        }
                        title={note.geometry.isMinimized ? 'Expand note' : 'Shade / minimize note'}
                        aria-label={note.geometry.isMinimized ? 'Expand note' : 'Minimize note'}
                        className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                      >
                        {note.geometry.isMinimized ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronUp className="w-3.5 h-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          onUpdateNote(note.id, {
                            geometry: {
                              ...note.geometry,
                              isHidden: true,
                            },
                          })
                        }
                        title="Hide note to tray"
                        aria-label="Hide note to tray"
                        className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                      >
                        <EyeOff className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {/* Inline Color & Translucency Bar */}
                  {openColorNoteId === note.id && (
                    <div
                      onPointerDown={(e) => e.stopPropagation()}
                      className="px-3 py-2 border-b border-black/[0.06] dark:border-white/[0.06] bg-white/80 dark:bg-[#161B24]/90 flex items-center justify-between gap-3 shrink-0"
                    >
                      <div className="flex items-center gap-1.5">
                        {NOTE_COLOR_LIST.map((c: NoteColor) => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => onUpdateNote(note.id, { color: c })}
                            title={NOTE_COLORS[c].label}
                            className={`w-4 h-4 rounded-full border ${
                              note.color === c
                                ? 'ring-2 ring-slate-900 dark:ring-slate-100 ring-offset-1 dark:ring-offset-[#161B24]'
                                : 'border-slate-300 dark:border-slate-600'
                            }`}
                            style={{ backgroundColor: NOTE_COLORS[c].swatch }}
                          />
                        ))}
                      </div>
                      {windowTransparency && (
                        <label className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span>Opacity</span>
                          <input
                            type="range"
                            min={0.72}
                            max={1}
                            step={0.02}
                            value={note.geometry.opacity}
                            onChange={(e) =>
                              onUpdateNote(note.id, {
                                geometry: {
                                  ...note.geometry,
                                  opacity: Number(e.target.value),
                                },
                              })
                            }
                            className="w-16 accent-slate-800 dark:accent-slate-200"
                          />
                        </label>
                      )}
                    </div>
                  )}

                  {/* Window Body */}
                  {!note.geometry.isMinimized && (
                    <div
                      className="flex-1 min-h-0 flex flex-col select-text"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {note.kind === 'checklist' ? (
                        <ChecklistCard
                          note={note}
                          tasks={noteTasks}
                          completedTaskIds={completedIds}
                          weeklyResetDay={weeklyResetDay}
                          now={now}
                          compact
                          onUpdateNote={onUpdateNote}
                          onDeleteNote={onDeleteNote}
                          onAddTask={onAddTask}
                          onUpdateTask={onUpdateTask}
                          onDeleteTask={onDeleteTask}
                          onToggleTask={onToggleTask}
                          onReorderTasks={onReorderTasks}
                        />
                      ) : (
                        <TextNoteCard
                          note={note}
                          compact
                          onUpdateNote={onUpdateNote}
                          onDeleteNote={onDeleteNote}
                        />
                      )}
                    </div>
                  )}

                  {/* Resize Corner Handle */}
                  {!note.geometry.isMinimized && (
                    <div
                      onPointerDown={(e) => startPointerInteraction(e, note, 'resize')}
                      title="Drag to resize window"
                      className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize flex items-end justify-end p-1 opacity-40 hover:opacity-90 transition-opacity"
                    >
                      <svg width="8" height="8" viewBox="0 0 8 8" className="text-slate-500 dark:text-slate-400">
                        <path d="M7 1L1 7M7 4L4 7" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                      </svg>
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

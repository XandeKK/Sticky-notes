import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { ChecklistIcon, NoteColor, NoteKind, RecurrenceType } from '../types/notes';
import { CHECKLIST_ICONS, NOTE_COLOR_LIST, NOTE_COLORS } from '../utils/theme';
import { NoteIcon } from './NoteIcon';

interface CreateModalProps {
  isOpen: boolean;
  initialKind: NoteKind;
  initialRecurrence?: RecurrenceType;
  onClose: () => void;
  onCreate: (payload: {
    title: string;
    kind: NoteKind;
    content: string;
    recurrence: RecurrenceType | null;
    color: NoteColor;
    icon: ChecklistIcon;
    initialTasks: string[];
    pinned: boolean;
    alwaysOnTop: boolean;
  }) => void;
}

export function CreateModal({
  isOpen,
  initialKind,
  initialRecurrence = 'daily',
  onClose,
  onCreate,
}: CreateModalProps) {
  const [kind, setKind] = useState<NoteKind>(initialKind);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [recurrence, setRecurrence] = useState<RecurrenceType>(initialRecurrence);
  const [color, setColor] = useState<NoteColor>(initialKind === 'checklist' ? 'butter' : 'paper');
  const [icon, setIcon] = useState<ChecklistIcon>('check-square');
  const [taskLines, setTaskLines] = useState('');
  const [pinned, setPinned] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setKind(initialKind);
      setRecurrence(initialRecurrence);
      setColor(initialKind === 'checklist' ? 'butter' : 'paper');
      setIcon(
        initialRecurrence === 'daily'
          ? 'sun'
          : initialRecurrence === 'weekly'
            ? 'calendar'
            : 'repeat'
      );
      setTitle('');
      setContent('');
      setTaskLines('');
      setPinned(false);
      setAlwaysOnTop(false);
      setError('');
    }
  }, [isOpen, initialKind, initialRecurrence]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('Please enter a title for your note.');
      return;
    }

    const parsedTasks = taskLines
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    onCreate({
      title: trimmedTitle,
      kind,
      content: content.trim(),
      recurrence: kind === 'checklist' ? recurrence : null,
      color,
      icon,
      initialTasks: kind === 'checklist' ? parsedTasks : [],
      pinned,
      alwaysOnTop,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 backdrop-blur-[2px] p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-modal-title"
    >
      <div
        className="w-full max-w-lg rounded-xl bg-white dark:bg-[#151922] border border-[#E3E6EC] dark:border-[#242B38] shadow-xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#E3E6EC] dark:border-[#242B38]">
          <h2 id="create-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {kind === 'checklist' ? 'New Recurring Checklist' : 'New Sticky Note'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 flex flex-col gap-5">
          {/* Type Switch */}
          <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0E1219] border border-[#E3E6EC] dark:border-[#242B38]">
            <button
              type="button"
              onClick={() => setKind('checklist')}
              className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                kind === 'checklist'
                  ? 'bg-white dark:bg-[#1D2330] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Interactive Checklist
            </button>
            <button
              type="button"
              onClick={() => setKind('text')}
              className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                kind === 'text'
                  ? 'bg-white dark:bg-[#1D2330] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Plain Sticky Note
            </button>
          </div>

          {/* Title */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="note-title-input" className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Title
            </label>
            <input
              id="note-title-input"
              type="text"
              autoFocus
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError('');
              }}
              placeholder={
                kind === 'checklist' ? 'e.g., Morning Startup Routine' : 'e.g., Architecture Notes'
              }
              className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#0E1219] border border-[#D8DCE3] dark:border-[#293141] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500"
            />
            {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
          </div>

          {/* Recurrence Selection (for checklists) */}
          {kind === 'checklist' && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Recurrence Schedule
              </span>
              <div className="grid grid-cols-3 gap-2">
                {(['daily', 'weekly', 'monthly'] as RecurrenceType[]).map((rec) => {
                  const selected = recurrence === rec;
                  return (
                    <button
                      key={rec}
                      type="button"
                      onClick={() => setRecurrence(rec)}
                      className={`py-2 px-3 rounded-lg border text-xs font-medium capitalize transition-colors ${
                        selected
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-950 dark:border-slate-100'
                          : 'bg-white dark:bg-[#0E1219] text-slate-600 dark:text-slate-300 border-[#D8DCE3] dark:border-[#293141] hover:border-slate-400'
                      }`}
                    >
                      {rec}
                    </button>
                  );
                })}
              </div>
              <p className="text-[12px] text-slate-500 dark:text-slate-400">
                Resets automatically at the start of each local {recurrence === 'daily' ? 'day' : recurrence === 'weekly' ? 'week' : 'month'} while preserving all past history.
              </p>
            </div>
          )}

          {/* Initial Tasks or Plain Content */}
          {kind === 'checklist' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="initial-tasks-input" className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Initial Tasks (optional, one per line)
              </label>
              <textarea
                id="initial-tasks-input"
                rows={3}
                value={taskLines}
                onChange={(e) => setTaskLines(e.target.value)}
                placeholder={'Check system backups\nReview open pull requests\nPlan tomorrow’s priorities'}
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#0E1219] border border-[#D8DCE3] dark:border-[#293141] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 resize-none"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="note-content-input" className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Note Content
              </label>
              <textarea
                id="note-content-input"
                rows={4}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Jot down thoughts, commands, or reminders..."
                className="w-full px-3.5 py-2 text-sm rounded-lg bg-white dark:bg-[#0E1219] border border-[#D8DCE3] dark:border-[#293141] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 resize-none"
              />
            </div>
          )}

          {/* Color & Icon */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Note Color
              </span>
              <div className="flex items-center gap-2">
                {NOTE_COLOR_LIST.map((c) => {
                  const token = NOTE_COLORS[c];
                  return (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColor(c)}
                      title={token.label}
                      aria-label={`Color ${token.label}`}
                      className={`w-7 h-7 rounded-full border transition-transform ${
                        color === c
                          ? 'ring-2 ring-offset-2 ring-slate-900 dark:ring-slate-100 dark:ring-offset-[#151922] scale-105'
                          : 'border-slate-300 dark:border-slate-600 hover:scale-105'
                      }`}
                      style={{ backgroundColor: token.swatch }}
                    />
                  );
                })}
              </div>
            </div>

            {kind === 'checklist' && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Icon
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {CHECKLIST_ICONS.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setIcon(item.id)}
                      title={item.label}
                      aria-label={`Icon ${item.label}`}
                      className={`w-7 h-7 rounded-md flex items-center justify-center border transition-colors ${
                        icon === item.id
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-950 dark:border-slate-100'
                          : 'border-[#D8DCE3] dark:border-[#293141] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      <NoteIcon icon={item.id} className="w-3.5 h-3.5" />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Window Options */}
          <div className="flex flex-wrap items-center gap-5 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500"
              />
              Pin to top of dashboard
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={alwaysOnTop}
                onChange={(e) => setAlwaysOnTop(e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500"
              />
              Always on top on desktop
            </label>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E3E6EC] dark:border-[#242B38]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{kind === 'checklist' ? 'Create Checklist' : 'Create Note'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

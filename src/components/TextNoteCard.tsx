import { useState } from 'react';
import { Archive, Layers, MoreHorizontal, Pin, RotateCcw, Trash2 } from 'lucide-react';
import { NoteColor, StickyNote } from '../types/notes';
import { NOTE_COLOR_LIST, NOTE_COLORS } from '../utils/theme';

interface TextNoteCardProps {
  note: StickyNote;
  compact?: boolean;
  onUpdateNote: (noteId: string, patch: Partial<StickyNote>) => void;
  onDeleteNote: (noteId: string) => void;
  onOpenFloating?: (noteId: string) => void;
}

export function TextNoteCard({
  note,
  compact = false,
  onUpdateNote,
  onDeleteNote,
  onOpenFloating,
}: TextNoteCardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const colorToken = NOTE_COLORS[note.color] ?? NOTE_COLORS.paper;

  const formattedUpdated = new Date(note.updatedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });

  if (compact) {
    return (
      <div className="h-full flex flex-col">
        <textarea
          value={note.content}
          onChange={(e) => onUpdateNote(note.id, { content: e.target.value })}
          placeholder="Write your note..."
          aria-label={`Content of ${note.title}`}
          className="flex-1 w-full p-3.5 bg-transparent text-[13.5px] leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 resize-none focus:outline-none note-scroll"
        />
      </div>
    );
  }

  return (
    <article
      className={`flex flex-col rounded-xl border ${colorToken.surface} ${colorToken.border} shadow-xs hover:shadow-sm transition-shadow duration-150`}
    >
      <div className={`px-4 pt-3.5 pb-2.5 border-b ${colorToken.border} flex items-center justify-between gap-2`}>
        <input
          type="text"
          value={note.title}
          onChange={(e) => onUpdateNote(note.id, { title: e.target.value })}
          aria-label="Note title"
          className="flex-1 min-w-0 bg-transparent text-[15px] font-semibold text-slate-900 dark:text-slate-100 focus:outline-none truncate"
        />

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
            aria-label="Note options"
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>

          {menuOpen && (
            <>
              <div className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-8 z-30 w-48 rounded-lg bg-white dark:bg-[#191E2A] border border-[#E3E6EC] dark:border-[#2A3242] shadow-lg p-2 flex flex-col gap-1.5">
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

                <div className="border-t border-slate-100 dark:border-slate-800 pt-1 flex flex-col gap-0.5">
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
                        <span>Archive note</span>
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

      <textarea
        value={note.content}
        onChange={(e) => onUpdateNote(note.id, { content: e.target.value })}
        rows={6}
        placeholder="Jot down thoughts, reminders, or commands..."
        aria-label={`Content of ${note.title}`}
        className="w-full px-4 py-3 bg-transparent text-[13.5px] leading-relaxed text-slate-700 dark:text-slate-200 placeholder:text-slate-400 dark:placeholder:text-slate-500 resize-y focus:outline-none note-scroll"
      />

      <div className="px-4 py-2 border-t border-black/[0.05] dark:border-white/[0.05] flex items-center justify-between text-[11.5px] text-slate-400 dark:text-slate-500">
        <span>Plain note · Auto-saved</span>
        <span className="font-mono tabular-nums">Updated {formattedUpdated}</span>
      </div>
    </article>
  );
}

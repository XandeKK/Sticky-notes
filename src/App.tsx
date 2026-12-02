import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Bell,
  CheckSquare,
  Menu,
  Plus,
  Search,
  StickyNote as StickyNoteIcon,
  X,
} from 'lucide-react';
import {
  ActiveView,
  AppDataSnapshot,
  AppPreferences,
  ChecklistIcon,
  CompletionRecord,
  NoteColor,
  NoteKind,
  RecurrenceType,
  StickyNote,
  TaskItem,
} from './types/notes';
import {
  addLocalDays,
  createInitialSeedData,
  DEFAULT_PREFERENCES,
  describePeriod,
  getPeriodKey,
  getResetCountdown,
} from './utils/recurrence';
import { loadAppData, saveAppData, syncNativeNoteWindow } from './services/storage';
import { Sidebar } from './components/Sidebar';
import { ProgressRing } from './components/ProgressRing';
import { ChecklistCard } from './components/ChecklistCard';
import { TextNoteCard } from './components/TextNoteCard';
import { DesktopWorkspace } from './components/DesktopWorkspace';
import { HistoryView } from './components/HistoryView';
import { SettingsView } from './components/SettingsView';
import { CreateModal } from './components/CreateModal';

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export default function App() {
  const [notes, setNotes] = useState<StickyNote[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [completions, setCompletions] = useState<CompletionRecord[]>([]);
  const [preferences, setPreferences] = useState<AppPreferences>(DEFAULT_PREFERENCES);
  const [hydrated, setHydrated] = useState(false);

  const [activeView, setActiveView] = useState<ActiveView>('overview');
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [dismissedReminder, setDismissedReminder] = useState(false);

  // Local clock with optional rollover preview offset (in local days)
  const [realNow, setRealNow] = useState<Date>(() => new Date());
  const [simulatedOffsetDays, setSimulatedOffsetDays] = useState(0);

  const [createModal, setCreateModal] = useState<{
    open: boolean;
    kind: NoteKind;
    recurrence: RecurrenceType;
  }>({ open: false, kind: 'checklist', recurrence: 'daily' });

  const [toast, setToast] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const effectiveNow = useMemo(() => {
    if (simulatedOffsetDays === 0) return realNow;
    const shifted = addLocalDays(realNow, simulatedOffsetDays);
    shifted.setHours(realNow.getHours(), realNow.getMinutes(), realNow.getSeconds(), 0);
    return shifted;
  }, [realNow, simulatedOffsetDays]);

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Hydrate from Tauri SQLite or local browser store
  useEffect(() => {
    let active = true;
    loadAppData().then((data) => {
      if (!active) return;
      setNotes(data.notes);
      setTasks(data.tasks);
      setCompletions(data.completions);
      setPreferences(data.preferences);
      setHydrated(true);
    });
    return () => {
      active = false;
    };
  }, []);

  // Auto-save whenever state changes after hydration
  useEffect(() => {
    if (!hydrated) return;
    const snapshot: AppDataSnapshot = {
      version: 1,
      exportedAt: new Date().toISOString(),
      notes,
      tasks,
      completions,
      preferences,
    };
    saveAppData(snapshot);
  }, [hydrated, notes, tasks, completions, preferences]);

  // Sync Tailwind v4 .dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (preferences.theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [preferences.theme]);

  // Watch for local midnight rollover & system date changes every 30s
  useEffect(() => {
    const interval = window.setInterval(() => {
      setRealNow(new Date());
    }, 30_000);
    const onFocus = () => setRealNow(new Date());
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // Global keyboard shortcuts (Alt+N, Alt+C, Alt+D, Ctrl/Cmd+K)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (isInput) return;

      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setCreateModal({ open: true, kind: 'text', recurrence: 'daily' });
      } else if (e.altKey && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        setCreateModal({ open: true, kind: 'checklist', recurrence: 'daily' });
      } else if (e.altKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setActiveView('desktop');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Compute current period keys using local dates
  const currentPeriodKeys = useMemo(
    () => ({
      daily: getPeriodKey('daily', effectiveNow, preferences.weeklyResetDay),
      weekly: getPeriodKey('weekly', effectiveNow, preferences.weeklyResetDay),
      monthly: getPeriodKey('monthly', effectiveNow, preferences.weeklyResetDay),
    }),
    [effectiveNow, preferences.weeklyResetDay]
  );

  // Build lookup of completed task IDs for each checklist in its current local period
  const completedTaskIdsByNote = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const note of notes) {
      if (note.kind !== 'checklist' || !note.recurrence) continue;
      const periodKey = currentPeriodKeys[note.recurrence];
      const set = new Set<string>();
      for (const rec of completions) {
        if (rec.noteId === note.id && rec.periodKey === periodKey) {
          set.add(rec.taskId);
        }
      }
      map.set(note.id, set);
    }
    return map;
  }, [notes, completions, currentPeriodKeys]);

  // Compute progress summaries for Daily, Weekly, Monthly
  const summaryStats = useMemo(() => {
    const calc = (rec: RecurrenceType) => {
      const recNotes = notes.filter(
        (n) => !n.archived && n.kind === 'checklist' && n.recurrence === rec
      );
      let done = 0;
      let total = 0;
      for (const n of recNotes) {
        const noteTasks = tasks.filter((t) => t.noteId === n.id);
        const completedSet = completedTaskIdsByNote.get(n.id) ?? new Set<string>();
        total += noteTasks.length;
        done += noteTasks.filter((t) => completedSet.has(t.id)).length;
      }
      return { done, total, checklistsCount: recNotes.length };
    };

    const daily = calc('daily');
    const weekly = calc('weekly');
    const monthly = calc('monthly');
    const activeNotes = notes.filter((n) => !n.archived);
    const archivedNotes = notes.filter((n) => n.archived);
    const hiddenNotes = activeNotes.filter((n) => n.geometry.isHidden);
    const floatingCount = activeNotes.filter((n) => !n.geometry.isHidden).length;

    return {
      daily,
      weekly,
      monthly,
      floatingCount,
      archivedCount: archivedNotes.length,
      hiddenNotes,
    };
  }, [notes, tasks, completedTaskIdsByNote]);

  // Search filtering across note titles, note content, task titles, and task details
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesSearch = useCallback(
    (note: StickyNote) => {
      if (!normalizedQuery) return true;
      if (note.title.toLowerCase().includes(normalizedQuery)) return true;
      if (note.content.toLowerCase().includes(normalizedQuery)) return true;
      const noteTasks = tasks.filter((t) => t.noteId === note.id);
      return noteTasks.some(
        (t) =>
          t.title.toLowerCase().includes(normalizedQuery) ||
          t.details.toLowerCase().includes(normalizedQuery)
      );
    },
    [normalizedQuery, tasks]
  );

  const sortNotes = (list: StickyNote[]) =>
    [...list].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  // Mutations
  const handleCreateNote = (payload: {
    title: string;
    kind: NoteKind;
    content: string;
    recurrence: RecurrenceType | null;
    color: NoteColor;
    icon: ChecklistIcon;
    initialTasks: string[];
    pinned: boolean;
    alwaysOnTop: boolean;
  }) => {
    const nowIso = new Date().toISOString();
    const noteId = uid('note');
    const activeCount = notes.filter((n) => !n.archived).length;
    const maxZ = notes.reduce((max, n) => Math.max(max, n.geometry.zIndex), 10);
    const offset = (activeCount % 6) * 32;

    const newNote: StickyNote = {
      id: noteId,
      title: payload.title,
      kind: payload.kind,
      content: payload.content,
      recurrence: payload.kind === 'checklist' ? payload.recurrence ?? 'daily' : null,
      color: payload.color,
      icon: payload.icon,
      pinned: payload.pinned,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      geometry: {
        x: 48 + offset,
        y: 44 + offset,
        width: 330,
        height: payload.kind === 'checklist' ? 375 : 240,
        zIndex: maxZ + 1,
        isFloating: true,
        isMinimized: false,
        isHidden: false,
        alwaysOnTop: payload.alwaysOnTop || preferences.defaultAlwaysOnTop,
        opacity: preferences.defaultNoteOpacity,
      },
    };

    const createdTasks: TaskItem[] = payload.initialTasks.map((title, idx) => ({
      id: uid('task'),
      noteId,
      title,
      details: '',
      position: idx,
      createdAt: nowIso,
    }));

    setNotes((prev) => [newNote, ...prev]);
    if (createdTasks.length > 0) {
      setTasks((prev) => [...prev, ...createdTasks]);
    }
    showToast(
      payload.kind === 'checklist'
        ? `Created ${payload.recurrence} checklist "${payload.title}".`
        : `Created sticky note "${payload.title}".`
    );
  };

  const handleUpdateNote = useCallback((noteId: string, patch: Partial<StickyNote>) => {
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? {
              ...n,
              ...patch,
              updatedAt: new Date().toISOString(),
            }
          : n
      )
    );
  }, []);

  const handleDeleteNote = useCallback(
    (noteId: string) => {
      const target = notes.find((n) => n.id === noteId);
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
      setTasks((prev) => prev.filter((t) => t.noteId !== noteId));
      // Keep historical completion records intact or remove if user explicitly deleted note;
      // keeping history only for existing notes prevents orphan confusion.
      setCompletions((prev) => prev.filter((c) => c.noteId !== noteId));
      if (target) showToast(`Deleted "${target.title}".`);
    },
    [notes, showToast]
  );

  const handleAddTask = useCallback((noteId: string, title: string, details: string) => {
    const nowIso = new Date().toISOString();
    setTasks((prev) => {
      const existing = prev.filter((t) => t.noteId === noteId);
      const nextPos = existing.reduce((m, t) => Math.max(m, t.position), -1) + 1;
      return [
        ...prev,
        {
          id: uid('task'),
          noteId,
          title,
          details,
          position: nextPos,
          createdAt: nowIso,
        },
      ];
    });
    setNotes((prev) =>
      prev.map((n) => (n.id === noteId ? { ...n, updatedAt: nowIso } : n))
    );
  }, []);

  const handleUpdateTask = useCallback(
    (taskId: string, patch: Partial<Pick<TaskItem, 'title' | 'details'>>) => {
      setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, ...patch } : t)));
    },
    []
  );

  const handleDeleteTask = useCallback((taskId: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const handleToggleTask = useCallback(
    (note: StickyNote, task: TaskItem) => {
      if (!note.recurrence) return;
      const periodKey = getPeriodKey(note.recurrence, effectiveNow, preferences.weeklyResetDay);
      setCompletions((prev) => {
        const exists = prev.find((c) => c.taskId === task.id && c.periodKey === periodKey);
        if (exists) {
          return prev.filter((c) => c.id !== exists.id);
        }
        const record: CompletionRecord = {
          id: uid('cmp'),
          taskId: task.id,
          noteId: note.id,
          recurrence: note.recurrence!,
          periodKey,
          taskTitleSnapshot: task.title,
          completedAt: effectiveNow.toISOString(),
        };
        return [...prev, record];
      });
    },
    [effectiveNow, preferences.weeklyResetDay]
  );

  const handleReorderTasks = useCallback((noteId: string, orderedTaskIds: string[]) => {
    const rank = new Map(orderedTaskIds.map((id, index) => [id, index]));
    setTasks((prev) =>
      prev.map((t) =>
        t.noteId === noteId && rank.has(t.id) ? { ...t, position: rank.get(t.id)! } : t
      )
    );
  }, []);

  const handleBringToFront = useCallback((noteId: string) => {
    setNotes((prev) => {
      const maxZ = prev.reduce((m, n) => Math.max(m, n.geometry.zIndex), 10);
      return prev.map((n) =>
        n.id === noteId ? { ...n, geometry: { ...n.geometry, zIndex: maxZ + 1 } } : n
      );
    });
  }, []);

  const handleOpenFloating = useCallback(
    (noteId: string) => {
      setNotes((prev) => {
        const maxZ = prev.reduce((m, n) => Math.max(m, n.geometry.zIndex), 10);
        return prev.map((n) =>
          n.id === noteId
            ? {
                ...n,
                geometry: {
                  ...n.geometry,
                  isHidden: false,
                  isMinimized: false,
                  isFloating: true,
                  zIndex: maxZ + 1,
                },
              }
            : n
        );
      });
      syncNativeNoteWindow(noteId, 'open');
      setActiveView('desktop');
    },
    []
  );

  const handleRestoreHiddenNote = useCallback(
    (noteId: string) => {
      handleOpenFloating(noteId);
    },
    [handleOpenFloating]
  );

  const handleShowAllHidden = useCallback(() => {
    setNotes((prev) =>
      prev.map((n) =>
        !n.archived && n.geometry.isHidden
          ? { ...n, geometry: { ...n.geometry, isHidden: false, isMinimized: false } }
          : n
      )
    );
  }, []);

  const handleArrangeGrid = useCallback(() => {
    setNotes((prev) => {
      let col = 0;
      let row = 0;
      return prev.map((n) => {
        if (n.archived || n.geometry.isHidden) return n;
        const x = 32 + col * 356;
        const y = 32 + row * 404;
        col += 1;
        if (col >= 3) {
          col = 0;
          row += 1;
        }
        return {
          ...n,
          geometry: {
            ...n.geometry,
            x,
            y,
            width: 332,
            height: n.kind === 'checklist' ? 380 : 240,
            isMinimized: false,
          },
        };
      });
    });
    showToast('Arranged floating notes into a tidy grid.');
  }, [showToast]);

  const handleUpdatePreferences = useCallback((patch: Partial<AppPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleImportSnapshot = useCallback((imported: AppDataSnapshot) => {
    setNotes(imported.notes);
    setTasks(imported.tasks);
    setCompletions(imported.completions);
    setPreferences(imported.preferences);
  }, []);

  const handleResetDemoData = useCallback(() => {
    const fresh = createInitialSeedData(new Date());
    setNotes(fresh.notes);
    setTasks(fresh.tasks);
    setCompletions(fresh.completions);
    setPreferences((prev) => ({ ...fresh.preferences, theme: prev.theme }));
    setSimulatedOffsetDays(0);
    showToast('Restored initial sample notes and history.');
  }, [showToast]);

  const currentSnapshot: AppDataSnapshot = useMemo(
    () => ({
      version: 1,
      exportedAt: new Date().toISOString(),
      notes,
      tasks,
      completions,
      preferences,
    }),
    [notes, tasks, completions, preferences]
  );

  const viewTitleMap: Record<ActiveView, string> = {
    overview: 'Overview',
    desktop: 'Floating Desktop',
    daily: 'Daily Checklists',
    weekly: 'Weekly Checklists',
    monthly: 'Monthly Checklists',
    history: 'Completion History',
    archive: 'Archived Notes',
    settings: 'Preferences',
  };

  const renderChecklistSection = (rec: RecurrenceType) => {
    const period = describePeriod(rec, effectiveNow, preferences.weeklyResetDay, effectiveNow);
    const recNotes = sortNotes(
      notes.filter(
        (n) => !n.archived && n.kind === 'checklist' && n.recurrence === rec && matchesSearch(n)
      )
    );
    const stat =
      rec === 'daily'
        ? summaryStats.daily
        : rec === 'weekly'
          ? summaryStats.weekly
          : summaryStats.monthly;

    return (
      <div className="max-w-6xl mx-auto px-6 py-7 flex flex-col gap-6">
        <div className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] px-6 py-5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <ProgressRing completed={stat.done} total={stat.total} size={52} />
            <div>
              <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100 capitalize">
                {rec} Checklists
              </h1>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                <span>{period.label}</span>
                <span aria-hidden="true"> · </span>
                <span className="font-mono tabular-nums">
                  {stat.done}/{stat.total} tasks completed
                </span>
                <span aria-hidden="true"> · </span>
                <span>{getResetCountdown(rec, preferences.weeklyResetDay, effectiveNow)}</span>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setCreateModal({ open: true, kind: 'checklist', recurrence: rec })}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New {rec} checklist</span>
          </button>
        </div>

        {recNotes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#D5DAE2] dark:border-[#283040] p-12 text-center">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              {normalizedQuery
                ? `No ${rec} checklists match "${searchQuery}".`
                : `No ${rec} checklists yet`}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Create a recurring {rec} checklist to track routine tasks with automatic period resets.
            </p>
            {!normalizedQuery && (
              <button
                type="button"
                onClick={() => setCreateModal({ open: true, kind: 'checklist', recurrence: rec })}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create {rec} checklist</span>
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5 items-start">
            {recNotes.map((note) => (
              <ChecklistCard
                key={note.id}
                note={note}
                tasks={tasks.filter((t) => t.noteId === note.id)}
                completedTaskIds={completedTaskIdsByNote.get(note.id) ?? new Set<string>()}
                weeklyResetDay={preferences.weeklyResetDay}
                now={effectiveNow}
                onUpdateNote={handleUpdateNote}
                onDeleteNote={handleDeleteNote}
                onAddTask={handleAddTask}
                onUpdateTask={handleUpdateTask}
                onDeleteTask={handleDeleteTask}
                onToggleTask={handleToggleTask}
                onReorderTasks={handleReorderTasks}
                onOpenFloating={handleOpenFloating}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderOverview = () => {
    const activeChecklists = sortNotes(
      notes.filter((n) => !n.archived && n.kind === 'checklist' && matchesSearch(n))
    );
    const activePlainNotes = sortNotes(
      notes.filter((n) => !n.archived && n.kind === 'text' && matchesSearch(n))
    );
    const remainingDaily = summaryStats.daily.total - summaryStats.daily.done;

    return (
      <div className="max-w-6xl mx-auto px-6 py-7 flex flex-col gap-8">
        {/* Quiet Daily Reminder Banner (only when notifications enabled and daily tasks remain) */}
        {preferences.enableNotifications && !dismissedReminder && remainingDaily > 0 && (
          <div className="rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs text-amber-900 dark:text-amber-200">
              <Bell className="w-4 h-4 shrink-0" />
              <span>
                You have{' '}
                <strong className="font-mono tabular-nums">{remainingDaily}</strong> incomplete daily{' '}
                {remainingDaily === 1 ? 'task' : 'tasks'} remaining before midnight reset.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setDismissedReminder(true)}
              aria-label="Dismiss reminder"
              className="p-1 rounded text-amber-700 dark:text-amber-300 hover:bg-amber-200/50 dark:hover:bg-amber-900/40"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Recurrence Progress Overview Strip */}
        <section aria-label="Recurring progress overview" className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(
            [
              {
                id: 'daily' as const,
                title: 'Daily',
                stat: summaryStats.daily,
                stroke: 'stroke-amber-600 dark:stroke-amber-400',
              },
              {
                id: 'weekly' as const,
                title: 'Weekly',
                stat: summaryStats.weekly,
                stroke: 'stroke-emerald-600 dark:stroke-emerald-400',
              },
              {
                id: 'monthly' as const,
                title: 'Monthly',
                stat: summaryStats.monthly,
                stroke: 'stroke-blue-600 dark:stroke-blue-400',
              },
            ]
          ).map((item) => {
            const period = describePeriod(
              item.id,
              effectiveNow,
              preferences.weeklyResetDay,
              effectiveNow
            );
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveView(item.id)}
                className="text-left rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] px-5 py-4 hover:border-slate-300 dark:hover:border-slate-600 transition-colors flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    {item.title} · {period.shortLabel}
                  </div>
                  <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {item.stat.done}/{item.stat.total}{' '}
                    <span className="text-xs font-sans font-normal text-slate-500 dark:text-slate-400">
                      tasks
                    </span>
                  </div>
                  <div className="mt-1 text-[11.5px] text-slate-400 dark:text-slate-500">
                    {getResetCountdown(item.id, preferences.weeklyResetDay, effectiveNow)}
                  </div>
                </div>
                <ProgressRing
                  completed={item.stat.done}
                  total={item.stat.total}
                  size={50}
                  strokeClassName={item.stroke}
                />
              </button>
            );
          })}
        </section>

        {/* Active Recurring Checklists */}
        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Recurring Checklists
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Drag tasks to reorder · Check off items for the current local period
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreateModal({ open: true, kind: 'checklist', recurrence: 'daily' })}
              className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap"
            >
              + Add checklist
            </button>
          </div>

          {activeChecklists.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D5DAE2] dark:border-[#283040] p-10 text-center text-xs text-slate-500 dark:text-slate-400">
              {normalizedQuery
                ? `No checklists match "${searchQuery}".`
                : 'No recurring checklists yet. Click "New Checklist" to create one.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5 items-start">
              {activeChecklists.map((note) => (
                <ChecklistCard
                  key={note.id}
                  note={note}
                  tasks={tasks.filter((t) => t.noteId === note.id)}
                  completedTaskIds={completedTaskIdsByNote.get(note.id) ?? new Set<string>()}
                  weeklyResetDay={preferences.weeklyResetDay}
                  now={effectiveNow}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                  onAddTask={handleAddTask}
                  onUpdateTask={handleUpdateTask}
                  onDeleteTask={handleDeleteTask}
                  onToggleTask={handleToggleTask}
                  onReorderTasks={handleReorderTasks}
                  onOpenFloating={handleOpenFloating}
                />
              ))}
            </div>
          )}
        </section>

        {/* Plain Sticky Notes */}
        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Sticky Notes
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Quick scratchpads and reference notes · Changes save automatically
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreateModal({ open: true, kind: 'text', recurrence: 'daily' })}
              className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap"
            >
              + Add note
            </button>
          </div>

          {activePlainNotes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D5DAE2] dark:border-[#283040] p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              {normalizedQuery
                ? `No sticky notes match "${searchQuery}".`
                : 'No plain sticky notes yet. Create one for quick thoughts or snippets.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5 items-start">
              {activePlainNotes.map((note) => (
                <TextNoteCard
                  key={note.id}
                  note={note}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                  onOpenFloating={handleOpenFloating}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    );
  };

  const renderArchive = () => {
    const archived = sortNotes(notes.filter((n) => n.archived && matchesSearch(n)));
    return (
      <div className="max-w-6xl mx-auto px-6 py-7 flex flex-col gap-6">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            Archived Notes
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Archived notes stay out of your daily workspace while retaining their historical completion records.
          </p>
        </div>

        {archived.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#D5DAE2] dark:border-[#283040] p-12 text-center flex flex-col items-center gap-2">
            <Archive className="w-6 h-6 text-slate-300 dark:text-slate-600" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              Archive is empty
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm">
              Use the menu on any sticky note or checklist to archive old items without losing their history.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5 items-start">
            {archived.map((note) =>
              note.kind === 'checklist' ? (
                <ChecklistCard
                  key={note.id}
                  note={note}
                  tasks={tasks.filter((t) => t.noteId === note.id)}
                  completedTaskIds={completedTaskIdsByNote.get(note.id) ?? new Set<string>()}
                  weeklyResetDay={preferences.weeklyResetDay}
                  now={effectiveNow}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                  onAddTask={handleAddTask}
                  onUpdateTask={handleUpdateTask}
                  onDeleteTask={handleDeleteTask}
                  onToggleTask={handleToggleTask}
                  onReorderTasks={handleReorderTasks}
                />
              ) : (
                <TextNoteCard
                  key={note.id}
                  note={note}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                />
              )
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-[#F7F8FA] dark:bg-[#0C0F14] text-[#111827] dark:text-[#F3F4F6]">
      {/* Desktop Sidebar */}
      <div className="hidden md:block h-full">
        <Sidebar
          activeView={activeView}
          onSelectView={setActiveView}
          theme={preferences.theme}
          onToggleTheme={() =>
            handleUpdatePreferences({
              theme: preferences.theme === 'dark' ? 'light' : 'dark',
            })
          }
          counts={{
            dailyDone: summaryStats.daily.done,
            dailyTotal: summaryStats.daily.total,
            weeklyDone: summaryStats.weekly.done,
            weeklyTotal: summaryStats.weekly.total,
            monthlyDone: summaryStats.monthly.done,
            monthlyTotal: summaryStats.monthly.total,
            floatingCount: summaryStats.floatingCount,
            archivedCount: summaryStats.archivedCount,
          }}
          hiddenNotes={summaryStats.hiddenNotes}
          onRestoreHiddenNote={handleRestoreHiddenNote}
        />
      </div>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 md:hidden bg-slate-950/40 backdrop-blur-[1px] flex"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div className="h-full" onClick={(e) => e.stopPropagation()}>
            <Sidebar
              activeView={activeView}
              onSelectView={(v) => {
                setActiveView(v);
                setMobileMenuOpen(false);
              }}
              theme={preferences.theme}
              onToggleTheme={() =>
                handleUpdatePreferences({
                  theme: preferences.theme === 'dark' ? 'light' : 'dark',
                })
              }
              counts={{
                dailyDone: summaryStats.daily.done,
                dailyTotal: summaryStats.daily.total,
                weeklyDone: summaryStats.weekly.done,
                weeklyTotal: summaryStats.weekly.total,
                monthlyDone: summaryStats.monthly.done,
                monthlyTotal: summaryStats.monthly.total,
                floatingCount: summaryStats.floatingCount,
                archivedCount: summaryStats.archivedCount,
              }}
              hiddenNotes={summaryStats.hiddenNotes}
              onRestoreHiddenNote={(id) => {
                handleRestoreHiddenNote(id);
                setMobileMenuOpen(false);
              }}
            />
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 min-w-0 flex flex-col h-full">
        {/* Clean Contextual Top Bar */}
        <header className="h-14 shrink-0 px-4 sm:px-6 border-b border-[#E3E6EC] dark:border-[#1E2430] bg-white dark:bg-[#11151D] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-baseline gap-2.5 min-w-0">
              <span className="text-[15px] font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                {viewTitleMap[activeView]}
              </span>
              <span className="hidden sm:inline text-xs text-slate-400 dark:text-slate-500 whitespace-nowrap font-mono tabular-nums">
                {effectiveNow.toLocaleDateString(undefined, {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                })}
                {simulatedOffsetDays !== 0 && ` (${simulatedOffsetDays > 0 ? '+' : ''}${simulatedOffsetDays}d)`}
              </span>
            </div>
          </div>

          {/* Search & Primary Actions */}
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="relative hidden sm:block w-52 lg:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search notes & tasks..."
                aria-label="Search notes and tasks"
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-[#F4F6F9] dark:bg-[#181D28] border border-transparent focus:border-[#D0D6E0] dark:focus:border-[#2E3749] focus:bg-white dark:focus:bg-[#0E1219] text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none transition-colors"
              />
            </div>

            <button
              type="button"
              onClick={() => setCreateModal({ open: true, kind: 'text', recurrence: 'daily' })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              <StickyNoteIcon className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">New Note</span>
            </button>

            <button
              type="button"
              onClick={() =>
                setCreateModal({
                  open: true,
                  kind: 'checklist',
                  recurrence:
                    activeView === 'weekly' || activeView === 'monthly' ? activeView : 'daily',
                })
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white transition-colors whitespace-nowrap shrink-0"
            >
              <CheckSquare className="w-3.5 h-3.5" />
              <span>New Checklist</span>
            </button>
          </div>
        </header>

        {/* Main Scrollable Viewport */}
        <main className="flex-1 min-h-0 overflow-y-auto note-scroll">
          {!hydrated ? (
            <div className="max-w-6xl mx-auto px-6 py-8 grid grid-cols-1 md:grid-cols-3 gap-5">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-44 rounded-xl bg-slate-200/60 dark:bg-slate-800/40 animate-pulse"
                />
              ))}
            </div>
          ) : activeView === 'overview' ? (
            renderOverview()
          ) : activeView === 'desktop' ? (
            <DesktopWorkspace
              notes={notes}
              tasks={tasks}
              completedTaskIdsByNote={completedTaskIdsByNote}
              weeklyResetDay={preferences.weeklyResetDay}
              now={effectiveNow}
              windowTransparency={preferences.windowTransparency}
              onUpdateNote={handleUpdateNote}
              onDeleteNote={handleDeleteNote}
              onAddTask={handleAddTask}
              onUpdateTask={handleUpdateTask}
              onDeleteTask={handleDeleteTask}
              onToggleTask={handleToggleTask}
              onReorderTasks={handleReorderTasks}
              onBringToFront={handleBringToFront}
              onArrangeGrid={handleArrangeGrid}
              onShowAllHidden={handleShowAllHidden}
              onOpenCreate={(kind) =>
                setCreateModal({ open: true, kind, recurrence: 'daily' })
              }
            />
          ) : activeView === 'daily' ? (
            renderChecklistSection('daily')
          ) : activeView === 'weekly' ? (
            renderChecklistSection('weekly')
          ) : activeView === 'monthly' ? (
            renderChecklistSection('monthly')
          ) : activeView === 'history' ? (
            <HistoryView
              notes={notes}
              tasks={tasks}
              completions={completions}
              weeklyResetDay={preferences.weeklyResetDay}
              now={effectiveNow}
              simulatedOffsetDays={simulatedOffsetDays}
              onShiftSimulatedDays={(delta) => setSimulatedOffsetDays((d) => d + delta)}
              onResetSimulatedDate={() => setSimulatedOffsetDays(0)}
            />
          ) : activeView === 'archive' ? (
            renderArchive()
          ) : (
            <SettingsView
              preferences={preferences}
              snapshot={currentSnapshot}
              onUpdatePreferences={handleUpdatePreferences}
              onImportSnapshot={handleImportSnapshot}
              onResetDemoData={handleResetDemoData}
              onNotify={showToast}
            />
          )}
        </main>
      </div>

      {/* Create Note / Checklist Dialog */}
      <CreateModal
        isOpen={createModal.open}
        initialKind={createModal.kind}
        initialRecurrence={createModal.recurrence}
        onClose={() => setCreateModal((prev) => ({ ...prev, open: false }))}
        onCreate={handleCreateNote}
      />

      {/* Quiet Feedback Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 text-xs font-medium shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

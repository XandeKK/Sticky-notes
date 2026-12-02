import { useMemo, useState } from 'react';
import { CalendarClock, Check, Circle, RotateCcw } from 'lucide-react';
import { CompletionRecord, RecurrenceType, StickyNote, TaskItem } from '../types/notes';
import { getRecentPeriods } from '../utils/recurrence';
import { ProgressRing } from './ProgressRing';
import { NoteIcon } from './NoteIcon';

interface HistoryViewProps {
  notes: StickyNote[];
  tasks: TaskItem[];
  completions: CompletionRecord[];
  weeklyResetDay: number;
  now: Date;
  simulatedOffsetDays: number;
  onShiftSimulatedDays: (deltaDays: number) => void;
  onResetSimulatedDate: () => void;
}

export function HistoryView({
  notes,
  tasks,
  completions,
  weeklyResetDay,
  now,
  simulatedOffsetDays,
  onShiftSimulatedDays,
  onResetSimulatedDate,
}: HistoryViewProps) {
  const [recurrence, setRecurrence] = useState<RecurrenceType>('daily');

  const periods = useMemo(() => {
    const count = recurrence === 'daily' ? 14 : recurrence === 'weekly' ? 8 : 6;
    return getRecentPeriods(recurrence, count, weeklyResetDay, now);
  }, [recurrence, weeklyResetDay, now]);

  const [selectedPeriodKey, setSelectedPeriodKey] = useState<string>('');
  const activePeriod =
    periods.find((p) => p.periodKey === selectedPeriodKey) ?? periods[0];

  const matchingChecklists = useMemo(
    () => notes.filter((n) => n.kind === 'checklist' && n.recurrence === recurrence),
    [notes, recurrence]
  );

  // Map completions by periodKey
  const completionsByPeriod = useMemo(() => {
    const map = new Map<string, CompletionRecord[]>();
    for (const rec of completions) {
      if (rec.recurrence !== recurrence) continue;
      const list = map.get(rec.periodKey) ?? [];
      list.push(rec);
      map.set(rec.periodKey, list);
    }
    return map;
  }, [completions, recurrence]);

  const totalTasksInCategory = useMemo(() => {
    const noteIds = new Set(matchingChecklists.filter((n) => !n.archived).map((n) => n.id));
    return tasks.filter((t) => noteIds.has(t.noteId)).length;
  }, [matchingChecklists, tasks]);

  const selectedRecords = activePeriod
    ? completionsByPeriod.get(activePeriod.periodKey) ?? []
    : [];
  const selectedCompletedTaskIds = new Set(selectedRecords.map((r) => r.taskId));

  // Total completed across all active checklists in selected period
  const selectedCompletedCount = selectedRecords.length;

  return (
    <div className="max-w-6xl mx-auto px-6 py-7 flex flex-col gap-6">
      {/* Header Row & Period Type Switch */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            Completion History
          </h1>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Every recurrence period is preserved locally. Resets never erase past records.
          </p>
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-200/70 dark:bg-[#151922] border border-[#E3E6EC] dark:border-[#242B38]">
          {(['daily', 'weekly', 'monthly'] as RecurrenceType[]).map((rec) => (
            <button
              key={rec}
              type="button"
              onClick={() => {
                setRecurrence(rec);
                setSelectedPeriodKey('');
              }}
              className={`px-3.5 py-1.5 rounded-md text-xs font-medium capitalize transition-colors whitespace-nowrap ${
                recurrence === rec
                  ? 'bg-white dark:bg-[#222938] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {rec}
            </button>
          ))}
        </div>
      </div>

      {/* Local Date Rollover Verification Strip */}
      <div className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-300">
          <CalendarClock className="w-4 h-4 text-slate-400 shrink-0" />
          <span>
            Active local date:{' '}
            <strong className="font-mono font-medium text-slate-900 dark:text-slate-100 tabular-nums">
              {now.toLocaleDateString(undefined, {
                weekday: 'short',
                year: 'numeric',
                month: 'short',
                day: 'numeric',
              })}
            </strong>
            {simulatedOffsetDays !== 0 && (
              <span className="ml-2 text-amber-700 dark:text-amber-400 font-medium">
                (Previewing {simulatedOffsetDays > 0 ? `+${simulatedOffsetDays}` : simulatedOffsetDays}d rollover)
              </span>
            )}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onShiftSimulatedDays(1)}
            className="px-2.5 py-1 rounded-md text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            +1 Day
          </button>
          <button
            type="button"
            onClick={() => onShiftSimulatedDays(7)}
            className="px-2.5 py-1 rounded-md text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            +1 Week
          </button>
          <button
            type="button"
            onClick={() => onShiftSimulatedDays(31)}
            className="px-2.5 py-1 rounded-md text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            +1 Month
          </button>
          {simulatedOffsetDays !== 0 && (
            <button
              type="button"
              onClick={onResetSimulatedDate}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950 hover:opacity-90 transition-opacity whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Return to Today</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Two-Column History Explorer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Period Timeline */}
        <div className="lg:col-span-4 rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E3E6EC] dark:border-[#232A38] flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Recent {recurrence} periods</span>
            <span className="font-mono tabular-nums">{periods.length} shown</span>
          </div>
          <div className="divide-y divide-[#EEF0F4] dark:divide-[#1E2432] max-h-[540px] overflow-y-auto note-scroll">
            {periods.map((period) => {
              const periodRecs = completionsByPeriod.get(period.periodKey) ?? [];
              const done = periodRecs.length;
              const denom = Math.max(totalTasksInCategory, done);
              const pct = denom > 0 ? Math.round((done / denom) * 100) : 0;
              const isSelected = activePeriod?.periodKey === period.periodKey;

              return (
                <button
                  key={period.periodKey}
                  type="button"
                  onClick={() => setSelectedPeriodKey(period.periodKey)}
                  className={`w-full px-4 py-3 text-left transition-colors flex flex-col gap-1.5 ${
                    isSelected
                      ? 'bg-slate-900/[0.05] dark:bg-white/[0.06]'
                      : 'hover:bg-slate-50 dark:hover:bg-white/[0.025]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-[13.5px] font-medium truncate ${
                        isSelected
                          ? 'text-slate-950 dark:text-white'
                          : 'text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {period.label}
                    </span>
                    <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                      {done}/{denom}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-slate-800 dark:bg-slate-200 transition-[width] duration-200"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Selected Period Breakdown */}
        <div className="lg:col-span-8 rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] overflow-hidden">
          {activePeriod ? (
            <>
              <div className="px-6 py-4 border-b border-[#E3E6EC] dark:border-[#232A38] flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    {activePeriod.label}
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    {activePeriod.startDate === activePeriod.endDate
                      ? activePeriod.startDate
                      : `${activePeriod.startDate} to ${activePeriod.endDate}`}
                    {' · '}
                    {selectedCompletedCount} of {Math.max(totalTasksInCategory, selectedCompletedCount)} completed
                  </p>
                </div>
                <ProgressRing
                  completed={selectedCompletedCount}
                  total={Math.max(totalTasksInCategory, selectedCompletedCount)}
                  size={48}
                />
              </div>

              {matchingChecklists.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
                  No {recurrence} checklists exist yet.
                </div>
              ) : (
                <div className="divide-y divide-[#EEF0F4] dark:divide-[#1E2432]">
                  {matchingChecklists.map((note) => {
                    const noteTasks = tasks
                      .filter((t) => t.noteId === note.id)
                      .sort((a, b) => a.position - b.position);
                    const noteRecords = selectedRecords.filter((r) => r.noteId === note.id);
                    const existingIds = new Set(noteTasks.map((t) => t.id));
                    // Preserve snapshots of tasks that were completed in this historical period even if later deleted
                    const deletedSnapshotRecords = noteRecords.filter(
                      (r) => !existingIds.has(r.taskId)
                    );
                    const doneInNote =
                      noteTasks.filter((t) => selectedCompletedTaskIds.has(t.id)).length +
                      deletedSnapshotRecords.length;
                    const totalInNote = noteTasks.length + deletedSnapshotRecords.length;

                    return (
                      <div key={note.id} className="p-5 flex flex-col gap-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <NoteIcon icon={note.icon} className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {note.title}
                            </h3>
                            {note.archived && (
                              <span className="text-xs text-slate-400 dark:text-slate-500">
                                · Archived
                              </span>
                            )}
                          </div>
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {doneInNote}/{totalInNote} completed
                          </span>
                        </div>

                        {totalInNote === 0 ? (
                          <p className="text-xs text-slate-400 dark:text-slate-500">
                            No tasks recorded for this checklist.
                          </p>
                        ) : (
                          <ul className="flex flex-col gap-1.5">
                            {noteTasks.map((task) => {
                              const rec = noteRecords.find((r) => r.taskId === task.id);
                              const isDone = Boolean(rec);
                              return (
                                <li
                                  key={task.id}
                                  className="flex items-center justify-between gap-3 py-1.5 px-2.5 rounded-lg bg-slate-50/70 dark:bg-white/[0.025] text-[13px]"
                                >
                                  <span className="flex items-center gap-2.5 min-w-0">
                                    {isDone ? (
                                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 stroke-[2.5]" />
                                    ) : (
                                      <Circle className="w-3.5 h-3.5 text-slate-300 dark:text-slate-600 shrink-0" />
                                    )}
                                    <span
                                      className={`truncate ${
                                        isDone
                                          ? 'text-slate-800 dark:text-slate-100'
                                          : 'text-slate-400 dark:text-slate-500'
                                      }`}
                                    >
                                      {task.title}
                                    </span>
                                  </span>
                                  <span className="text-[11.5px] font-mono tabular-nums text-slate-400 dark:text-slate-500 shrink-0">
                                    {isDone ? 'Completed' : 'Pending'}
                                  </span>
                                </li>
                              );
                            })}
                            {deletedSnapshotRecords.map((rec) => (
                              <li
                                key={rec.id}
                                className="flex items-center justify-between gap-3 py-1.5 px-2.5 rounded-lg bg-slate-50/70 dark:bg-white/[0.025] text-[13px]"
                              >
                                <span className="flex items-center gap-2.5 min-w-0">
                                  <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 stroke-[2.5]" />
                                  <span className="truncate text-slate-600 dark:text-slate-300">
                                    {rec.taskTitleSnapshot}
                                  </span>
                                </span>
                                <span className="text-[11.5px] text-slate-400 dark:text-slate-500 shrink-0">
                                  Completed (removed task)
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

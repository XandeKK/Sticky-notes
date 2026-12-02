import {
  AppPreferences,
  CompletionRecord,
  PeriodDescriptor,
  RecurrenceType,
  StickyNote,
  TaskItem,
} from '../types/notes';

/**
 * Formats a Date into local YYYY-MM-DD without UTC timezone drift.
 */
export function toLocalDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parses a local YYYY-MM-DD string into a Date at local noon (safe against DST jumps).
 */
export function parseLocalDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0, 0);
}

/**
 * Adds local calendar days cleanly without UTC shift.
 */
export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12, 0, 0, 0);
}

/**
 * Computes the start date of the weekly period containing `date`,
 * anchored to the user's configured `weeklyResetDay` (0=Sun .. 6=Sat).
 */
export function getWeekStartDate(date: Date, weeklyResetDay: number): Date {
  const normalizedReset = ((weeklyResetDay % 7) + 7) % 7;
  const currentDow = date.getDay();
  const diff = (currentDow - normalizedReset + 7) % 7;
  return addLocalDays(date, -diff);
}

/**
 * Returns the canonical local period key for a recurrence type and date.
 * - daily:   "daily:YYYY-MM-DD"
 * - weekly:  "weekly:YYYY-MM-DD" (start date of week per weeklyResetDay)
 * - monthly: "monthly:YYYY-MM"
 */
export function getPeriodKey(
  recurrence: RecurrenceType,
  date: Date,
  weeklyResetDay: number
): string {
  if (recurrence === 'daily') {
    return `daily:${toLocalDateString(date)}`;
  }
  if (recurrence === 'weekly') {
    const start = getWeekStartDate(date, weeklyResetDay);
    return `weekly:${toLocalDateString(start)}`;
  }
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `monthly:${year}-${month}`;
}

const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];
const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Describes a period key with human-readable labels and local date bounds.
 */
export function describePeriod(
  recurrence: RecurrenceType,
  date: Date,
  weeklyResetDay: number,
  now: Date
): PeriodDescriptor {
  const periodKey = getPeriodKey(recurrence, date, weeklyResetDay);
  const currentKey = getPeriodKey(recurrence, now, weeklyResetDay);
  const isCurrent = periodKey === currentKey;

  if (recurrence === 'daily') {
    const startDate = toLocalDateString(date);
    const yesterdayKey = getPeriodKey('daily', addLocalDays(now, -1), weeklyResetDay);
    const baseLabel = `${SHORT_DAYS[date.getDay()]}, ${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
    const label = isCurrent
      ? `Today · ${baseLabel}`
      : periodKey === yesterdayKey
        ? `Yesterday · ${baseLabel}`
        : `${baseLabel}, ${date.getFullYear()}`;
    return {
      periodKey,
      recurrence,
      label,
      shortLabel: isCurrent ? 'Today' : `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`,
      startDate,
      endDate: startDate,
      isCurrent,
    };
  }

  if (recurrence === 'weekly') {
    const start = getWeekStartDate(date, weeklyResetDay);
    const end = addLocalDays(start, 6);
    const rangeLabel =
      start.getMonth() === end.getMonth()
        ? `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()}–${end.getDate()}, ${end.getFullYear()}`
        : `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()} – ${SHORT_MONTHS[end.getMonth()]} ${end.getDate()}, ${end.getFullYear()}`;
    return {
      periodKey,
      recurrence,
      label: isCurrent ? `This Week · ${rangeLabel}` : rangeLabel,
      shortLabel: isCurrent
        ? 'This week'
        : `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()}–${end.getDate()}`,
      startDate: toLocalDateString(start),
      endDate: toLocalDateString(end),
      isCurrent,
    };
  }

  const year = date.getFullYear();
  const month = date.getMonth();
  const firstDay = new Date(year, month, 1, 12, 0, 0, 0);
  const lastDay = new Date(year, month + 1, 0, 12, 0, 0, 0);
  const monthLabel = `${FULL_MONTHS[month]} ${year}`;
  return {
    periodKey,
    recurrence,
    label: isCurrent ? `This Month · ${monthLabel}` : monthLabel,
    shortLabel: `${SHORT_MONTHS[month]} ${year}`,
    startDate: toLocalDateString(firstDay),
    endDate: toLocalDateString(lastDay),
    isCurrent,
  };
}

/**
 * Generates a descending list of recent periods (current period first).
 */
export function getRecentPeriods(
  recurrence: RecurrenceType,
  count: number,
  weeklyResetDay: number,
  now: Date
): PeriodDescriptor[] {
  const periods: PeriodDescriptor[] = [];
  for (let i = 0; i < count; i++) {
    let targetDate: Date;
    if (recurrence === 'daily') {
      targetDate = addLocalDays(now, -i);
    } else if (recurrence === 'weekly') {
      targetDate = addLocalDays(now, -i * 7);
    } else {
      targetDate = new Date(now.getFullYear(), now.getMonth() - i, 15, 12, 0, 0, 0);
    }
    periods.push(describePeriod(recurrence, targetDate, weeklyResetDay, now));
  }
  return periods;
}

/**
 * Computes human-readable time remaining until the next local recurrence reset.
 */
export function getResetCountdown(
  recurrence: RecurrenceType,
  weeklyResetDay: number,
  now: Date
): string {
  if (recurrence === 'daily') {
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    const diffMs = Math.max(0, nextMidnight.getTime() - now.getTime());
    const hours = Math.floor(diffMs / 3_600_000);
    const mins = Math.floor((diffMs % 3_600_000) / 60_000);
    if (hours === 0) return `Resets in ${mins}m`;
    return `Resets in ${hours}h ${mins}m`;
  }

  if (recurrence === 'weekly') {
    const start = getWeekStartDate(now, weeklyResetDay);
    const nextWeekStart = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, 0, 0, 0, 0);
    const diffDays = Math.ceil((nextWeekStart.getTime() - now.getTime()) / 86_400_000);
    return diffDays <= 1 ? 'Resets tomorrow' : `Resets in ${diffDays}d`;
  }

  const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0, 0);
  const diffDays = Math.ceil((nextMonthStart.getTime() - now.getTime()) / 86_400_000);
  return diffDays <= 1 ? 'Resets tomorrow' : `Resets in ${diffDays}d`;
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  theme: 'light',
  weeklyResetDay: 1, // Monday
  startMinimized: false,
  launchAtLogin: false,
  enableNotifications: false,
  defaultAlwaysOnTop: false,
  defaultNoteOpacity: 0.96,
  windowTransparency: true,
  displayServer: 'auto',
  globalNewNoteShortcut: 'Ctrl+Alt+N',
};

/**
 * Generates clean, practical initial notes, checklists, tasks, and multi-period
 * completion history relative to the user's current local date so the app is
 * immediately rich and testable out of the box.
 */
export function createInitialSeedData(now: Date = new Date()): {
  notes: StickyNote[];
  tasks: TaskItem[];
  completions: CompletionRecord[];
  preferences: AppPreferences;
} {
  const isoNow = now.toISOString();
  const resetDay = DEFAULT_PREFERENCES.weeklyResetDay;

  const notes: StickyNote[] = [
    {
      id: 'note-daily-focus',
      title: 'Daily Essentials',
      kind: 'checklist',
      content: 'Core habits and daily work cadence.',
      recurrence: 'daily',
      color: 'butter',
      icon: 'sun',
      pinned: true,
      archived: false,
      createdAt: isoNow,
      updatedAt: isoNow,
      geometry: {
        x: 36,
        y: 36,
        width: 330,
        height: 390,
        zIndex: 12,
        isFloating: true,
        isMinimized: false,
        isHidden: false,
        alwaysOnTop: true,
        opacity: 0.98,
      },
    },
    {
      id: 'note-weekly-review',
      title: 'Weekly Maintenance',
      kind: 'checklist',
      content: 'Keep system, inbox, and sprint organized.',
      recurrence: 'weekly',
      color: 'sage',
      icon: 'calendar',
      pinned: true,
      archived: false,
      createdAt: isoNow,
      updatedAt: isoNow,
      geometry: {
        x: 396,
        y: 36,
        width: 330,
        height: 365,
        zIndex: 11,
        isFloating: true,
        isMinimized: false,
        isHidden: false,
        alwaysOnTop: false,
        opacity: 0.97,
      },
    },
    {
      id: 'note-monthly-ops',
      title: 'Monthly Reset',
      kind: 'checklist',
      content: 'Finances, backups, and Linux workstation upkeep.',
      recurrence: 'monthly',
      color: 'sky',
      icon: 'repeat',
      pinned: false,
      archived: false,
      createdAt: isoNow,
      updatedAt: isoNow,
      geometry: {
        x: 756,
        y: 36,
        width: 330,
        height: 360,
        zIndex: 10,
        isFloating: true,
        isMinimized: false,
        isHidden: false,
        alwaysOnTop: false,
        opacity: 0.96,
      },
    },
    {
      id: 'note-scratchpad',
      title: 'Quick Scratchpad',
      kind: 'text',
      content:
        'Wayland notes:\n- Keep compositor blur subtle for crisp font rendering\n- Verify global shortcuts portal (xdg-desktop-portal)\n\nReading list:\n- Designing Data-Intensive Applications (Ch. 7)\n- Rust Atomics and Locks',
      recurrence: null,
      color: 'paper',
      icon: 'book',
      pinned: false,
      archived: false,
      createdAt: isoNow,
      updatedAt: isoNow,
      geometry: {
        x: 36,
        y: 452,
        width: 350,
        height: 230,
        zIndex: 9,
        isFloating: true,
        isMinimized: false,
        isHidden: false,
        alwaysOnTop: false,
        opacity: 0.96,
      },
    },
  ];

  const tasks: TaskItem[] = [
    // Daily Essentials
    {
      id: 't-d1',
      noteId: 'note-daily-focus',
      title: 'Review today’s top 3 priorities',
      details: 'Write them down before checking messages or Slack.',
      position: 0,
      createdAt: isoNow,
    },
    {
      id: 't-d2',
      noteId: 'note-daily-focus',
      title: '90-minute deep work session',
      details: 'Silence notifications and close non-essential terminals.',
      position: 1,
      createdAt: isoNow,
    },
    {
      id: 't-d3',
      noteId: 'note-daily-focus',
      title: 'Clear inbox & pull request reviews',
      details: 'Respond to blockers before midday.',
      position: 2,
      createdAt: isoNow,
    },
    {
      id: 't-d4',
      noteId: 'note-daily-focus',
      title: '30-minute walk or stretch break',
      details: 'Step away from monitors mid-afternoon.',
      position: 3,
      createdAt: isoNow,
    },
    {
      id: 't-d5',
      noteId: 'note-daily-focus',
      title: 'End-of-day commit & desk tidy',
      details: 'Push work-in-progress branch and note tomorrow’s first step.',
      position: 4,
      createdAt: isoNow,
    },

    // Weekly Maintenance
    {
      id: 't-w1',
      noteId: 'note-weekly-review',
      title: 'Run system package updates',
      details: 'Check kernel updates and clean orphaned packages.',
      position: 0,
      createdAt: isoNow,
    },
    {
      id: 't-w2',
      noteId: 'note-weekly-review',
      title: 'Review calendar for next 7 days',
      details: 'Block focus time around scheduled meetings.',
      position: 1,
      createdAt: isoNow,
    },
    {
      id: 't-w3',
      noteId: 'note-weekly-review',
      title: 'Organize Downloads & project folders',
      details: 'Archive finished assets and clear temporary builds.',
      position: 2,
      createdAt: isoNow,
    },
    {
      id: 't-w4',
      noteId: 'note-weekly-review',
      title: 'Backup dotfiles & local SQLite notes',
      details: 'Verify encrypted backup completed cleanly.',
      position: 3,
      createdAt: isoNow,
    },

    // Monthly Reset
    {
      id: 't-m1',
      noteId: 'note-monthly-ops',
      title: 'Reconcile monthly budget & subscriptions',
      details: 'Cancel unused cloud or SaaS trials.',
      position: 0,
      createdAt: isoNow,
    },
    {
      id: 't-m2',
      noteId: 'note-monthly-ops',
      title: 'Verify offsite SSD & cloud backups',
      details: 'Run integrity check on last snapshot.',
      position: 1,
      createdAt: isoNow,
    },
    {
      id: 't-m3',
      noteId: 'note-monthly-ops',
      title: 'Audit SSH keys & password manager',
      details: 'Rotate expiring tokens and prune stale keys.',
      position: 2,
      createdAt: isoNow,
    },
    {
      id: 't-m4',
      noteId: 'note-monthly-ops',
      title: 'Archive completed sticky notes',
      details: 'Keep the desktop clean and lightweight.',
      position: 3,
      createdAt: isoNow,
    },
  ];

  // Build realistic historical completions across today + past days, weeks, and months
  const completions: CompletionRecord[] = [];
  const pushCompletion = (
    taskId: string,
    noteId: string,
    recurrence: RecurrenceType,
    periodDate: Date
  ) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const periodKey = getPeriodKey(recurrence, periodDate, resetDay);
    completions.push({
      id: `cmp-${taskId}-${periodKey}`,
      taskId,
      noteId,
      recurrence,
      periodKey,
      taskTitleSnapshot: task.title,
      completedAt: periodDate.toISOString(),
    });
  };

  // Today: 3 of 5 completed
  ['t-d1', 't-d2', 't-d3'].forEach((id) => pushCompletion(id, 'note-daily-focus', 'daily', now));
  // Yesterday: 5 of 5 completed
  const d1 = addLocalDays(now, -1);
  ['t-d1', 't-d2', 't-d3', 't-d4', 't-d5'].forEach((id) =>
    pushCompletion(id, 'note-daily-focus', 'daily', d1)
  );
  // 2 days ago: 4 of 5 completed
  const d2 = addLocalDays(now, -2);
  ['t-d1', 't-d2', 't-d4', 't-d5'].forEach((id) =>
    pushCompletion(id, 'note-daily-focus', 'daily', d2)
  );
  // 3 days ago: 3 of 5 completed
  const d3 = addLocalDays(now, -3);
  ['t-d1', 't-d2', 't-d3'].forEach((id) =>
    pushCompletion(id, 'note-daily-focus', 'daily', d3)
  );

  // This week: 2 of 4 completed
  ['t-w1', 't-w2'].forEach((id) => pushCompletion(id, 'note-weekly-review', 'weekly', now));
  // Last week: 4 of 4 completed
  const w1 = addLocalDays(now, -7);
  ['t-w1', 't-w2', 't-w3', 't-w4'].forEach((id) =>
    pushCompletion(id, 'note-weekly-review', 'weekly', w1)
  );
  // 2 weeks ago: 3 of 4 completed
  const w2 = addLocalDays(now, -14);
  ['t-w1', 't-w2', 't-w4'].forEach((id) =>
    pushCompletion(id, 'note-weekly-review', 'weekly', w2)
  );

  // This month: 1 of 4 completed
  ['t-m1'].forEach((id) => pushCompletion(id, 'note-monthly-ops', 'monthly', now));
  // Last month: 4 of 4 completed
  const m1 = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12, 0, 0, 0);
  ['t-m1', 't-m2', 't-m3', 't-m4'].forEach((id) =>
    pushCompletion(id, 'note-monthly-ops', 'monthly', m1)
  );

  return {
    notes,
    tasks,
    completions,
    preferences: DEFAULT_PREFERENCES,
  };
}

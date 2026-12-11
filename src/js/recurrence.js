/**
 * Local-date recurrence engine (zero UTC drift).
 * Matches Rust src-tauri/src/recurrence.rs period key format 1:1.
 */

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const WEEKDAY_SHORT = [...SHORT_DAYS];
export const WEEKDAY_NAMES = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];

export function daysInMonth(year, month1Based) {
  return new Date(year, month1Based, 0).getDate();
}

export function normalizeScheduleDays(days) {
  if (!Array.isArray(days)) return [];
  const unique = new Set();
  for (const raw of days) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 6) {
      unique.add(n);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

export function normalizeDayOfMonth(day) {
  if (day === null || day === undefined || day === '') return null;
  const n = Number(day);
  if (!Number.isInteger(n) || n < 1 || n > 31) return null;
  return n;
}

export function normalizeReminderTime(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function formatOrdinalDay(day) {
  const n = Number(day);
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export function toLocalDateString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addLocalDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12, 0, 0, 0);
}

export function getWeekStartDate(date, weeklyResetDay) {
  const reset = ((Number(weeklyResetDay) % 7) + 7) % 7;
  const dow = date.getDay();
  const diff = (dow - reset + 7) % 7;
  return addLocalDays(date, -diff);
}

export function getPeriodKey(recurrence, date = new Date(), weeklyResetDay = 1) {
  if (recurrence === 'daily') {
    return `daily:${toLocalDateString(date)}`;
  }
  if (recurrence === 'weekly') {
    return `weekly:${toLocalDateString(getWeekStartDate(date, weeklyResetDay))}`;
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `monthly:${y}-${m}`;
}

/**
 * Resolves a task's effective reset cadence.
 * Matches Rust `recurrence::effective_task_recurrence` 1:1.
 */
export function getEffectiveTaskRecurrence(noteRecurrence, task) {
  const explicit = task?.scheduleRecurrence;
  if (explicit === 'daily' || explicit === 'weekly' || explicit === 'monthly') {
    return explicit;
  }
  if (normalizeDayOfMonth(task?.scheduleDayOfMonth) !== null) {
    return 'monthly';
  }
  const days = normalizeScheduleDays(task?.scheduleDays);
  if (days.length === 1) {
    return 'weekly';
  }
  if (days.length > 1) {
    return 'daily';
  }
  if (noteRecurrence === 'daily' || noteRecurrence === 'weekly' || noteRecurrence === 'monthly') {
    return noteRecurrence;
  }
  return null;
}

export function getEffectiveTaskPeriodKey(
  noteRecurrence,
  task,
  date = new Date(),
  weeklyResetDay = 1
) {
  const effective = getEffectiveTaskRecurrence(noteRecurrence, task);
  if (!effective) return null;
  return getPeriodKey(effective, date, weeklyResetDay);
}

/**
 * Returns true if the task is scheduled/due on the given local calendar date.
 * Matches Rust `recurrence::is_task_scheduled_for_date` 1:1.
 */
export function isTaskScheduledForDate(
  noteRecurrence,
  task,
  date = new Date(),
  weeklyResetDay = 1
) {
  const days = normalizeScheduleDays(task?.scheduleDays);
  if (days.length > 0) {
    return days.includes(date.getDay());
  }
  const dom = normalizeDayOfMonth(task?.scheduleDayOfMonth);
  if (dom !== null) {
    const maxDay = daysInMonth(date.getFullYear(), date.getMonth() + 1);
    return date.getDate() === Math.min(dom, maxDay);
  }
  const effective = getEffectiveTaskRecurrence(noteRecurrence, task);
  if (effective === 'daily') return true;
  if (effective === 'weekly') {
    const reset = ((Number(weeklyResetDay) % 7) + 7) % 7;
    return date.getDay() === reset;
  }
  if (effective === 'monthly') {
    return date.getDate() === 1;
  }
  return normalizeReminderTime(task?.reminderTime) !== null;
}

export function isTaskCompletedForDate(
  note,
  task,
  completions,
  weeklyResetDay = 1,
  date = new Date()
) {
  const periodKey = getEffectiveTaskPeriodKey(
    note?.recurrence || null,
    task,
    date,
    weeklyResetDay
  );
  if (!periodKey) {
    return Boolean(task?.completed);
  }
  return (completions || []).some(
    (c) => c.taskId === task.id && c.periodKey === periodKey
  );
}

export function hasExplicitTaskSchedule(task) {
  return (
    normalizeScheduleDays(task?.scheduleDays).length > 0 ||
    normalizeDayOfMonth(task?.scheduleDayOfMonth) !== null ||
    Boolean(task?.scheduleRecurrence) ||
    normalizeReminderTime(task?.reminderTime) !== null
  );
}

export function formatTaskScheduleLabel(task) {
  const days = normalizeScheduleDays(task?.scheduleDays);
  if (days.length === 7) return 'Every day';
  if (days.length > 0) {
    return `Every ${days.map((d) => SHORT_DAYS[d]).join(', ')}`;
  }
  const dom = normalizeDayOfMonth(task?.scheduleDayOfMonth);
  if (dom !== null) {
    return `Monthly (${formatOrdinalDay(dom)})`;
  }
  if (task?.scheduleRecurrence === 'daily') return 'Daily';
  if (task?.scheduleRecurrence === 'weekly') return 'Weekly';
  if (task?.scheduleRecurrence === 'monthly') return 'Monthly';
  return '';
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Evaluates due task reminders for a given local Date/time.
 * Mirrors Rust `reminders::collect_due_reminders` 1:1.
 */
export function evaluateDueReminders(
  data,
  now = new Date(),
  deliveredKeys = new Set(),
  { force = false } = {}
) {
  const prefs = data?.preferences || {};
  if (!force && !prefs.enableNotifications) return [];
  if (!force && prefs.notifyScheduledTasks === false) return [];

  const weeklyResetDay = Number(prefs.weeklyResetDay ?? 1);
  const defaultTime = normalizeReminderTime(prefs.defaultReminderTime) || '09:00';
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const dateStr = toLocalDateString(now);

  const noteMap = new Map();
  for (const n of data?.notes || []) {
    if (!n.archived && n.kind === 'checklist') {
      noteMap.set(n.id, n);
    }
  }

  const completions = data?.completions || [];
  const due = [];

  for (const task of data?.tasks || []) {
    const note = noteMap.get(task.noteId);
    if (!note) continue;
    if (task.reminderEnabled === false) continue;

    if (!isTaskScheduledForDate(note.recurrence, task, now, weeklyResetDay)) {
      continue;
    }
    if (isTaskCompletedForDate(note, task, completions, weeklyResetDay, now)) {
      continue;
    }

    const effectiveTime = normalizeReminderTime(task.reminderTime) || defaultTime;
    if (!force && nowMinutes < timeToMinutes(effectiveTime)) {
      continue;
    }

    const occurrenceKey = `${task.id}@${dateStr}@${effectiveTime}`;
    if (!force && deliveredKeys.has(occurrenceKey)) {
      continue;
    }

    const explicitLabel = formatTaskScheduleLabel(task);
    const scheduleLabel =
      explicitLabel ||
      (note.recurrence
        ? note.recurrence.charAt(0).toUpperCase() + note.recurrence.slice(1)
        : 'Scheduled');

    due.push({
      occurrenceKey,
      noteId: note.id,
      noteTitle: note.title,
      taskId: task.id,
      taskTitle: task.title,
      scheduleLabel,
      reminderTime: effectiveTime,
    });
  }

  return due;
}

export function describePeriod(recurrence, date, weeklyResetDay, now = new Date()) {
  const periodKey = getPeriodKey(recurrence, date, weeklyResetDay);
  const currentKey = getPeriodKey(recurrence, now, weeklyResetDay);
  const isCurrent = periodKey === currentKey;

  if (recurrence === 'daily') {
    const yestKey = getPeriodKey('daily', addLocalDays(now, -1), weeklyResetDay);
    const base = `${SHORT_DAYS[date.getDay()]}, ${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
    return {
      periodKey,
      isCurrent,
      label: isCurrent ? `Today · ${base}` : periodKey === yestKey ? `Yesterday · ${base}` : `${base}, ${date.getFullYear()}`,
    };
  }

  if (recurrence === 'weekly') {
    const start = getWeekStartDate(date, weeklyResetDay);
    const end = addLocalDays(start, 6);
    const range =
      start.getMonth() === end.getMonth()
        ? `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()}–${end.getDate()}, ${end.getFullYear()}`
        : `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()} – ${SHORT_MONTHS[end.getMonth()]} ${end.getDate()}, ${end.getFullYear()}`;
    return {
      periodKey,
      isCurrent,
      label: isCurrent ? `This Week · ${range}` : range,
    };
  }

  const label = `${FULL_MONTHS[date.getMonth()]} ${date.getFullYear()}`;
  return {
    periodKey,
    isCurrent,
    label: isCurrent ? `This Month · ${label}` : label,
  };
}

export function getRecentPeriods(recurrence, count, weeklyResetDay, now = new Date()) {
  const list = [];
  for (let i = 0; i < count; i++) {
    let target;
    if (recurrence === 'daily') {
      target = addLocalDays(now, -i);
    } else if (recurrence === 'weekly') {
      target = addLocalDays(now, -i * 7);
    } else {
      target = new Date(now.getFullYear(), now.getMonth() - i, 15, 12, 0, 0, 0);
    }
    list.push(describePeriod(recurrence, target, weeklyResetDay, now));
  }
  return list;
}

export function getResetCountdown(recurrence, weeklyResetDay = 1, now = new Date()) {
  if (recurrence === 'daily') {
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    const diffMs = Math.max(0, nextMidnight.getTime() - now.getTime());
    const hours = Math.floor(diffMs / 3_600_000);
    const mins = Math.floor((diffMs % 3_600_000) / 60_000);
    return hours === 0 ? `Resets in ${mins}m` : `Resets in ${hours}h ${mins}m`;
  }
  if (recurrence === 'weekly') {
    const start = getWeekStartDate(now, weeklyResetDay);
    const nextStart = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, 0, 0, 0, 0);
    const days = Math.ceil((nextStart.getTime() - now.getTime()) / 86_400_000);
    return days <= 1 ? 'Resets tomorrow' : `Resets in ${days}d`;
  }
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0, 0);
  const days = Math.ceil((nextMonth.getTime() - now.getTime()) / 86_400_000);
  return days <= 1 ? 'Resets tomorrow' : `Resets in ${days}d`;
}

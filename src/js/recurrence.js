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

export const WEEKDAY_NAMES = [
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
];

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

use crate::models::TaskItem;
use chrono::{Datelike, Duration, Local, NaiveDate};

/// Computes the canonical local period key without UTC timezone drift.
/// `weekly_reset_day`: 0 = Sunday, 1 = Monday, ..., 6 = Saturday.
pub fn current_period_key(recurrence: &str, weekly_reset_day: u32) -> String {
    let today: NaiveDate = Local::now().date_naive();
    period_key_for_date(recurrence, today, weekly_reset_day)
}

pub fn period_key_for_date(recurrence: &str, date: NaiveDate, weekly_reset_day: u32) -> String {
    match recurrence {
        "daily" => format!("daily:{}", date.format("%Y-%m-%d")),
        "weekly" => {
            let reset = weekly_reset_day % 7;
            let dow = date.weekday().num_days_from_sunday();
            let diff = (dow + 7 - reset) % 7;
            let week_start = date - Duration::days(diff as i64);
            format!("weekly:{}", week_start.format("%Y-%m-%d"))
        }
        "monthly" => format!("monthly:{}", date.format("%Y-%m")),
        _ => format!("daily:{}", date.format("%Y-%m-%d")),
    }
}

/// Returns the number of calendar days in the given `(year, month)` (1..=12).
pub fn days_in_month(year: i32, month: u32) -> u8 {
    let (next_y, next_m) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let first_of_next = NaiveDate::from_ymd_opt(next_y, next_m, 1)
        .unwrap_or_else(|| NaiveDate::from_ymd_opt(year, month, 28).unwrap());
    let last_of_curr = first_of_next - Duration::days(1);
    last_of_curr.day() as u8
}

/// Sanitizes weekday list: keeps only `0..=6`, deduplicates, and sorts ascending.
pub fn normalize_schedule_days(days: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = days.iter().copied().filter(|&d| d <= 6).collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// Sanitizes day-of-month (`1..=31`).
pub fn normalize_day_of_month(day: Option<u8>) -> Option<u8> {
    day.filter(|&d| (1..=31).contains(&d))
}

/// Sanitizes `"HH:MM"` 24-hour local reminder time string.
pub fn normalize_reminder_time(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() != 2 {
        return None;
    }
    let hour: u32 = parts[0].parse().ok()?;
    let minute: u32 = parts[1].parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(format!("{:02}:{:02}", hour, minute))
}

/// Serializes `schedule_days` as compact comma-separated string for SQLite storage (e.g., `"1"` or `"1,4"`).
pub fn encode_schedule_days(days: &[u8]) -> String {
    normalize_schedule_days(days)
        .into_iter()
        .map(|d| d.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

/// Parses `schedule_days` from SQLite text (supports both `"1,2"` and JSON `"[1,2]"`).
pub fn decode_schedule_days(raw: &str) -> Vec<u8> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Vec<u8>>(trimmed) {
            return normalize_schedule_days(&parsed);
        }
    }
    let vals: Vec<u8> = trimmed
        .split(',')
        .filter_map(|part| part.trim().parse::<u8>().ok())
        .collect();
    normalize_schedule_days(&vals)
}

/// Determines the effective recurrence cadence for a specific checklist item.
/// - Per-task explicit `schedule_recurrence` wins if set.
/// - Otherwise a task with `schedule_day_of_month` is `"monthly"`.
/// - Otherwise a task with `schedule_days`:
///   - 1 specific weekday (e.g., Monday "Trim nails") -> `"weekly"` (resets each week).
///   - multiple weekdays (e.g., Mon + Thu) -> `"daily"` (resets for each scheduled day).
/// - Otherwise inherits parent checklist `note_recurrence` (`None` for regular non-recurring).
pub fn effective_task_recurrence<'a>(
    note_recurrence: Option<&'a str>,
    task: &'a TaskItem,
) -> Option<&'a str> {
    if let Some(ref rec) = task.schedule_recurrence {
        match rec.as_str() {
            "daily" | "weekly" | "monthly" => return Some(rec.as_str()),
            _ => {}
        }
    }
    if task.schedule_day_of_month.is_some() {
        return Some("monthly");
    }
    if !task.schedule_days.is_empty() {
        return if task.schedule_days.len() == 1 {
            Some("weekly")
        } else {
            Some("daily")
        };
    }
    note_recurrence
}

/// Computes the effective period key for a task on `date`, or `None` if it is a non-recurring regular item.
pub fn effective_task_period_key(
    note_recurrence: Option<&str>,
    task: &TaskItem,
    date: NaiveDate,
    weekly_reset_day: u32,
) -> Option<String> {
    effective_task_recurrence(note_recurrence, task)
        .map(|rec| period_key_for_date(rec, date, weekly_reset_day))
}

/// Returns `true` if `task` is scheduled to occur on `date` (for "Due Today" and reminder checks).
pub fn is_task_scheduled_for_date(
    note_recurrence: Option<&str>,
    task: &TaskItem,
    date: NaiveDate,
    weekly_reset_day: u32,
) -> bool {
    if !task.schedule_days.is_empty() {
        let dow = date.weekday().num_days_from_sunday() as u8;
        return task.schedule_days.contains(&dow);
    }
    if let Some(dom) = task.schedule_day_of_month {
        let max_day = days_in_month(date.year(), date.month());
        let clamped = dom.clamp(1, max_day) as u32;
        return date.day() == clamped;
    }
    match effective_task_recurrence(note_recurrence, task) {
        Some("daily") => true,
        Some("weekly") => {
            let dow = date.weekday().num_days_from_sunday();
            dow == (weekly_reset_day % 7)
        }
        Some("monthly") => date.day() == 1,
        _ => task.reminder_time.is_some(),
    }
}

pub fn format_weekday_short(day: u8) -> &'static str {
    match day {
        0 => "Sun",
        1 => "Mon",
        2 => "Tue",
        3 => "Wed",
        4 => "Thu",
        5 => "Fri",
        6 => "Sat",
        _ => "",
    }
}

pub fn format_ordinal_day(day: u8) -> String {
    let suffix = match day % 100 {
        11 | 12 | 13 => "th",
        _ => match day % 10 {
            1 => "st",
            2 => "nd",
            3 => "rd",
            _ => "th",
        },
    };
    format!("{}{}", day, suffix)
}

pub fn format_task_schedule_label(note_recurrence: Option<&str>, task: &TaskItem) -> String {
    if !task.schedule_days.is_empty() {
        let names: Vec<&str> = task
            .schedule_days
            .iter()
            .copied()
            .filter(|&d| d <= 6)
            .map(format_weekday_short)
            .collect();
        if !names.is_empty() {
            return format!("Every {}", names.join(", "));
        }
    }
    if let Some(dom) = task.schedule_day_of_month {
        return format!("Monthly ({})", format_ordinal_day(dom));
    }
    match effective_task_recurrence(note_recurrence, task) {
        Some("daily") => "Daily".to_string(),
        Some("weekly") => "Weekly".to_string(),
        Some("monthly") => "Monthly".to_string(),
        _ => "Scheduled".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_task() -> TaskItem {
        TaskItem {
            id: "t1".into(),
            note_id: "n1".into(),
            title: "Trim nails".into(),
            details: String::new(),
            position: 0,
            completed: false,
            schedule_days: Vec::new(),
            schedule_day_of_month: None,
            schedule_recurrence: None,
            reminder_time: None,
            reminder_enabled: true,
            created_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn test_daily_and_monthly_keys() {
        let d = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        assert_eq!(period_key_for_date("daily", d, 1), "daily:2026-12-01");
        assert_eq!(period_key_for_date("monthly", d, 1), "monthly:2026-12");
    }

    #[test]
    fn test_weekly_reset_day() {
        // 2026-12-01 is a Tuesday (dow = 2). Monday reset (1) -> 2026-11-30.
        let tuesday = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        assert_eq!(period_key_for_date("weekly", tuesday, 1), "weekly:2026-11-30");
        // Wednesday reset (3) -> previous Wednesday 2026-11-25.
        assert_eq!(period_key_for_date("weekly", tuesday, 3), "weekly:2026-11-25");
    }

    #[test]
    fn test_weekday_and_monthly_task_schedules() {
        // 2026-11-30 = Monday (1), 2026-12-01 = Tuesday (2)
        let monday = NaiveDate::from_ymd_opt(2026, 11, 30).unwrap();
        let tuesday = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();

        let mut trim_nails = sample_task();
        trim_nails.schedule_days = vec![1];
        assert!(is_task_scheduled_for_date(Some("weekly"), &trim_nails, monday, 1));
        assert!(!is_task_scheduled_for_date(Some("weekly"), &trim_nails, tuesday, 1));
        assert_eq!(effective_task_recurrence(None, &trim_nails), Some("weekly"));

        let mut waxing = sample_task();
        waxing.title = "Waxing".into();
        waxing.schedule_days = vec![2];
        assert!(!is_task_scheduled_for_date(Some("weekly"), &waxing, monday, 1));
        assert!(is_task_scheduled_for_date(Some("weekly"), &waxing, tuesday, 1));

        // Monthly haircut on the 31st clamps cleanly to Feb 28 in non-leap year 2026
        let mut haircut = sample_task();
        haircut.title = "Haircut".into();
        haircut.schedule_recurrence = Some("monthly".into());
        haircut.schedule_day_of_month = Some(31);
        let feb_28 = NaiveDate::from_ymd_opt(2026, 2, 28).unwrap();
        let feb_27 = NaiveDate::from_ymd_opt(2026, 2, 27).unwrap();
        assert!(is_task_scheduled_for_date(None, &haircut, feb_28, 1));
        assert!(!is_task_scheduled_for_date(None, &haircut, feb_27, 1));
        assert_eq!(
            effective_task_period_key(None, &haircut, feb_28, 1),
            Some("monthly:2026-02".into())
        );
    }
}

use chrono::{Datelike, Duration, Local, NaiveDate};

/// Computes the canonical local period key for a recurrence cadence without UTC drift.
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

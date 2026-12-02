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

#[cfg(test)]
mod tests {
    use super::*;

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
}

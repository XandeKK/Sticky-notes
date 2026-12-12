use crate::db::Database;
use crate::models::{DueReminder, StickyNote};
use crate::recurrence::{
    effective_task_period_key, format_task_schedule_label, is_task_scheduled_for_date,
    normalize_reminder_time,
};
use chrono::{DateTime, Local, Timelike};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

fn parse_hhmm(raw: &str) -> Option<(u32, u32)> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 2 {
        return None;
    }
    let h: u32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    if h > 23 || m > 59 {
        return None;
    }
    Some((h, m))
}

/// Evaluates all active checklists and returns tasks whose scheduled occurrence is due at `now`
/// and has not yet been completed for the current period.
///
/// - When `force_check` is `false` (automatic background scheduler):
///   - Respects `preferences.enable_notifications` & `preferences.notify_scheduled_tasks`.
///   - Only includes tasks whose `reminder_time` (or `default_reminder_time`) has been reached today.
///   - Skips reminders already recorded in `reminder_deliveries`.
/// - When `force_check` is `true` (manual "Check reminders now" button):
///   - Returns all incomplete tasks scheduled for today even before their reminder time.
pub fn collect_due_reminders(
    db: &Database,
    now: DateTime<Local>,
    force_check: bool,
) -> Result<Vec<DueReminder>, String> {
    let data = db.get_all_data().map_err(|e| e.to_string())?;
    let prefs = &data.preferences;

    if !force_check && (!prefs.enable_notifications || !prefs.notify_scheduled_tasks) {
        return Ok(Vec::new());
    }

    let today = now.date_naive();
    let now_minutes = now.hour() * 60 + now.minute();
    let default_time = normalize_reminder_time(Some(&prefs.default_reminder_time))
        .unwrap_or_else(|| "09:00".to_string());

    let notes_by_id: HashMap<&str, &StickyNote> = data
        .notes
        .iter()
        .filter(|n| !n.archived && n.kind == "checklist")
        .map(|n| (n.id.as_str(), n))
        .collect();

    let completed_keys: HashSet<(&str, &str)> = data
        .completions
        .iter()
        .map(|c| (c.task_id.as_str(), c.period_key.as_str()))
        .collect();

    let mut due = Vec::new();

    for task in &data.tasks {
        let Some(&note) = notes_by_id.get(task.note_id.as_str()) else {
            continue;
        };
        if !task.reminder_enabled {
            continue;
        }

        // Check whether this task is scheduled for today (specific weekday, monthly day, daily, etc.)
        if !is_task_scheduled_for_date(
            note.recurrence.as_deref(),
            task,
            today,
            prefs.weekly_reset_day,
        ) {
            continue;
        }

        // Skip tasks that are already completed for their current active period
        let is_done = match effective_task_period_key(
            note.recurrence.as_deref(),
            task,
            today,
            prefs.weekly_reset_day,
        ) {
            Some(ref period_key) => completed_keys.contains(&(task.id.as_str(), period_key.as_str())),
            None => task.completed,
        };
        if is_done {
            continue;
        }

        // Determine reminder clock time for this task
        let rem_time = normalize_reminder_time(task.reminder_time.as_deref())
            .unwrap_or_else(|| default_time.clone());

        if !force_check {
            if let Some((rh, rm)) = parse_hhmm(&rem_time) {
                let target_minutes = rh * 60 + rm;
                if now_minutes < target_minutes {
                    continue;
                }
            }
        }

        let occurrence_key = format!("{}:{}:{}", task.id, today.format("%Y-%m-%d"), rem_time);
        if !force_check && db.is_reminder_delivered(&occurrence_key).unwrap_or(false) {
            continue;
        }

        let schedule_label = format_task_schedule_label(note.recurrence.as_deref(), task);
        let note_title = if note.title.trim().is_empty() {
            "Checklist".to_string()
        } else {
            note.title.clone()
        };

        due.push(DueReminder {
            occurrence_key,
            task_id: task.id.clone(),
            note_id: note.id.clone(),
            note_title,
            task_title: task.title.clone(),
            schedule_label,
            reminder_time: rem_time,
        });
    }

    Ok(due)
}

/// Evaluates due reminders and records them as delivered in SQLite so neither desktop nor
/// Android background workers ever duplicate a notification for the same scheduled occurrence.
pub fn collect_and_mark_due_reminders(
    db: &Database,
    now: DateTime<Local>,
) -> Result<Vec<DueReminder>, String> {
    let due = collect_due_reminders(db, now, false)?;
    for rem in &due {
        let _ = db.mark_reminder_delivered(&rem.occurrence_key, &rem.task_id);
    }
    Ok(due)
}

/// Checks for due scheduled task reminders and dispatches native OS notifications via
/// `tauri-plugin-notification` on both Linux desktop and Android.
pub fn check_and_dispatch_reminders(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    force_check: bool,
) -> Result<Vec<DueReminder>, String> {
    let now = Local::now();
    let due = {
        let guard = db.lock().map_err(|e| e.to_string())?;
        if force_check {
            collect_due_reminders(&guard, now, true)?
        } else {
            collect_and_mark_due_reminders(&guard, now)?
        }
    };

    if due.is_empty() {
        return Ok(due);
    }

    if due.len() <= 3 {
        for rem in &due {
            let title = format!("Smart Sticky Notes · {}", rem.note_title);
            let body = format!("{} ({} · {})", rem.task_title, rem.schedule_label, rem.reminder_time);
            let _ = app
                .notification()
                .builder()
                .title(title)
                .body(body)
                .show();
        }
    } else {
        let preview_titles: Vec<&str> = due.iter().take(3).map(|r| r.task_title.as_str()).collect();
        let remaining = due.len() - preview_titles.len();
        let body = format!(
            "{} + {} more scheduled task{}",
            preview_titles.join(", "),
            remaining,
            if remaining == 1 { "" } else { "s" }
        );
        let _ = app
            .notification()
            .builder()
            .title(format!("Smart Sticky Notes ({} tasks due today)", due.len()))
            .body(body)
            .show();
    }

    Ok(due)
}

/// Starts the periodic in-process scheduled reminder loop (every 30 seconds).
/// Runs on Linux desktop (persisting while minimized to tray) and on Android while active.
/// On Android when the app is closed, the native WorkManager + JNI bridge invokes
/// `collect_and_mark_due_reminders` automatically in the background!
pub fn start_reminder_scheduler_loop(app: AppHandle, db: Arc<Mutex<Database>>) {
    tauri::async_runtime::spawn(async move {
        // Brief startup delay so desktop windows/tray/Android WebView & notification channel initialize first
        #[cfg(any(target_os = "android", target_os = "ios"))]
        tokio::time::sleep(Duration::from_secs(8)).await;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        tokio::time::sleep(Duration::from_secs(4)).await;
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        loop {
            interval.tick().await;
            let _ = check_and_dispatch_reminders(&app, &db, false);
        }
    });
}

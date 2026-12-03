use crate::db::Database;
use crate::models::CreateNoteInput;
use crate::windows::{
    hide_all_note_windows, open_note_window, show_all_note_windows, toggle_sidebar_window,
};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

pub fn setup_system_tray(app: &AppHandle, db: Arc<Mutex<Database>>) -> tauri::Result<()> {
    let new_note = MenuItem::with_id(app, "tray_new_note", "New Sticky Note", true, None::<&str>)?;
    let new_regular = MenuItem::with_id(
        app,
        "tray_new_regular",
        "New Regular Checklist",
        true,
        None::<&str>,
    )?;
    let new_daily = MenuItem::with_id(
        app,
        "tray_new_daily",
        "New Daily Checklist",
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let toggle_sidebar = MenuItem::with_id(
        app,
        "tray_toggle_sidebar",
        "Show / Hide Desktop Sidebar",
        true,
        None::<&str>,
    )?;
    let show_all = MenuItem::with_id(
        app,
        "tray_show_all",
        "Show All Notes",
        true,
        None::<&str>,
    )?;
    let hide_all = MenuItem::with_id(
        app,
        "tray_hide_all",
        "Hide All Notes",
        true,
        None::<&str>,
    )?;
    let open_mgr = MenuItem::with_id(
        app,
        "tray_open_manager",
        "Open Notes Manager",
        true,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "tray_quit", "Quit Smart Sticky Notes", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &new_note,
            &new_regular,
            &new_daily,
            &sep1,
            &toggle_sidebar,
            &show_all,
            &hide_all,
            &open_mgr,
            &sep2,
            &quit,
        ],
    )?;

    let db_menu = Arc::clone(&db);
    let mut builder = TrayIconBuilder::with_id("smart-sticky-tray")
        .menu(&menu)
        .tooltip("Smart Sticky Notes")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "tray_new_note" => {
                if let Ok(mut guard) = db_menu.lock() {
                    if let Ok(created) = guard.create_note(CreateNoteInput {
                        title: "Quick Note".to_string(),
                        kind: "text".to_string(),
                        content: Some(String::new()),
                        recurrence: None,
                        color: Some("butter".to_string()),
                        pinned: Some(false),
                        always_on_top: None,
                        initial_tasks: None,
                    }) {
                        let history = guard.get_history_status().ok();
                        drop(guard);
                        let _ = open_note_window(app, &db_menu, &created);
                        let _ = app.emit("notes-changed", ());
                        if let Some(status) = history {
                            let _ = app.emit("history-changed", status);
                        }
                    }
                }
            }
            "tray_new_regular" => {
                if let Ok(mut guard) = db_menu.lock() {
                    if let Ok(created) = guard.create_note(CreateNoteInput {
                        title: "Regular Checklist".to_string(),
                        kind: "checklist".to_string(),
                        content: Some(String::new()),
                        recurrence: None,
                        color: Some("butter".to_string()),
                        pinned: Some(false),
                        always_on_top: None,
                        initial_tasks: None,
                    }) {
                        let history = guard.get_history_status().ok();
                        drop(guard);
                        let _ = open_note_window(app, &db_menu, &created);
                        let _ = app.emit("notes-changed", ());
                        if let Some(status) = history {
                            let _ = app.emit("history-changed", status);
                        }
                    }
                }
            }
            "tray_new_daily" => {
                if let Ok(mut guard) = db_menu.lock() {
                    if let Ok(created) = guard.create_note(CreateNoteInput {
                        title: "Daily Checklist".to_string(),
                        kind: "checklist".to_string(),
                        content: Some(String::new()),
                        recurrence: Some("daily".to_string()),
                        color: Some("sage".to_string()),
                        pinned: Some(false),
                        always_on_top: None,
                        initial_tasks: None,
                    }) {
                        let history = guard.get_history_status().ok();
                        drop(guard);
                        let _ = open_note_window(app, &db_menu, &created);
                        let _ = app.emit("notes-changed", ());
                        if let Some(status) = history {
                            let _ = app.emit("history-changed", status);
                        }
                    }
                }
            }
            "tray_toggle_sidebar" => {
                let _ = toggle_sidebar_window(app, &db_menu);
            }
            "tray_show_all" => {
                let _ = show_all_note_windows(app, &db_menu);
            }
            "tray_hide_all" => {
                let _ = hide_all_note_windows(app, &db_menu);
            }
            "tray_open_manager" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "tray_quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    if win.is_visible().unwrap_or(false) {
                        let _ = win.hide();
                    } else {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _ = builder.build(app)?;
    Ok(())
}

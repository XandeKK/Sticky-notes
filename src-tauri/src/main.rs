#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod recurrence;
mod windows;

use db::{AppDataSnapshot, Database};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, State};

struct AppState {
    db: Mutex<Database>,
}

#[tauri::command]
fn load_snapshot(state: State<'_, AppState>) -> Result<Option<AppDataSnapshot>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.load_snapshot().map_err(|e| e.to_string())
}

#[tauri::command]
fn save_snapshot(state: State<'_, AppState>, snapshot: AppDataSnapshot) -> Result<(), String> {
    let mut db = state.db.lock().map_err(|e| e.to_string())?;
    db.save_snapshot(&snapshot).map_err(|e| e.to_string())
}

#[tauri::command]
fn manage_note_window(app: AppHandle, note_id: String, action: String) -> Result<(), String> {
    windows::manage_floating_note_window(&app, &note_id, &action)
}

#[tauri::command]
fn get_local_period_key(recurrence_kind: String, weekly_reset_day: u32) -> String {
    recurrence::current_period_key(&recurrence_kind, weekly_reset_day)
}

fn main() {
    let database = Database::open_default().expect("failed to initialize local SQLite database");

    tauri::Builder::default()
        .manage(AppState {
            db: Mutex::new(database),
        })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Open Dashboard", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let _tray = TrayIconBuilder::new()
                .menu(&tray_menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_snapshot,
            save_snapshot,
            manage_note_window,
            get_local_period_key
        ])
        .run(tauri::generate_context!())
        .expect("error while running Smart Sticky Notes");
}

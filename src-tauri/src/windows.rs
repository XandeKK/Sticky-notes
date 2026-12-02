use crate::db::Database;
use crate::models::{StickyNote, SystemInfo};
use std::env;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Size, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub const SHADED_HEIGHT: f64 = 42.0;

pub fn note_window_label(note_id: &str) -> String {
    format!("sticky-{}", note_id)
}

pub fn is_wayland_session() -> bool {
    env::var("XDG_SESSION_TYPE")
        .map(|v| v.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
        || env::var("WAYLAND_DISPLAY").is_ok()
}

pub fn collect_system_info(db_path: String) -> SystemInfo {
    let display_server = if is_wayland_session() {
        "Wayland".to_string()
    } else if env::var("DISPLAY").is_ok() {
        "X11".to_string()
    } else {
        "Unknown".to_string()
    };
    let desktop_env = env::var("XDG_CURRENT_DESKTOP")
        .or_else(|_| env::var("DESKTOP_SESSION"))
        .unwrap_or_else(|_| "Linux Desktop".to_string());
    SystemInfo {
        display_server,
        desktop_env,
        db_path,
    }
}

/// Spawns or focuses an independent native floating Linux desktop window for a sticky note.
pub fn open_note_window(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    note: &StickyNote,
) -> Result<(), String> {
    let label = note_window_label(&note.id);

    // Mark visible in SQLite
    if let Ok(guard) = db.lock() {
        let _ = guard.set_note_hidden(&note.id, false);
    }

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_always_on_top(note.always_on_top);
        let _ = existing.set_focus();
        let _ = app.emit("notes-changed", ());
        return Ok(());
    }

    let url = WebviewUrl::App(format!("note.html?id={}", note.id).into());
    let initial_height = if note.is_shaded {
        SHADED_HEIGHT
    } else {
        note.height.max(180) as f64
    };

    let mut builder = WebviewWindowBuilder::new(app, &label, url)
        .title(&note.title)
        .inner_size(note.width.max(240) as f64, initial_height)
        .min_inner_size(240.0, SHADED_HEIGHT)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .skip_taskbar(true)
        .always_on_top(note.always_on_top);

    // X11 supports exact absolute screen coordinates; Wayland delegates initial placement
    // to the compositor (GNOME Mutter / KDE KWin), avoiding protocol warnings.
    if !is_wayland_session() {
        builder = builder.position(note.x.max(0) as f64, note.y.max(0) as f64);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    // Wire native OS window lifecycle events directly back into SQLite
    let db_for_events = Arc::clone(db);
    let note_id_for_events = note.id.clone();
    let app_for_events = app.clone();
    let win_for_events = window.clone();

    window.on_window_event(move |event| match event {
        WindowEvent::Moved(pos) => {
            if let Ok(guard) = db_for_events.lock() {
                let _ = guard.update_window_position(&note_id_for_events, pos.x, pos.y);
            }
        }
        WindowEvent::Resized(size) => {
            // Convert physical pixels to logical pixels using current monitor scale factor
            let scale = win_for_events.scale_factor().unwrap_or(1.0);
            let logical_w = (size.width as f64 / scale).round() as i32;
            let logical_h = (size.height as f64 / scale).round() as i32;
            if logical_h > (SHADED_HEIGHT as i32 + 24) {
                if let Ok(guard) = db_for_events.lock() {
                    let _ = guard.update_window_size(&note_id_for_events, logical_w, logical_h);
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            // Closing a floating sticky note hides it without deleting its content!
            api.prevent_close();
            let _ = win_for_events.hide();
            if let Ok(guard) = db_for_events.lock() {
                let _ = guard.set_note_hidden(&note_id_for_events, true);
            }
            let _ = app_for_events.emit("notes-changed", ());
        }
        _ => {}
    });

    let _ = app.emit("notes-changed", ());
    Ok(())
}

/// Restores all non-archived, non-hidden sticky notes onto the Linux desktop at startup.
pub fn restore_startup_windows(app: &AppHandle, db: &Arc<Mutex<Database>>) {
    let notes = match db.lock() {
        Ok(guard) => guard.get_all_notes().unwrap_or_default(),
        Err(_) => return,
    };
    for note in notes {
        if !note.archived && !note.is_hidden {
            let _ = open_note_window(app, db, &note);
        }
    }
}

pub fn hide_note_window(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    note_id: &str,
) -> Result<(), String> {
    let label = note_window_label(note_id);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.hide();
    }
    if let Ok(guard) = db.lock() {
        let _ = guard.set_note_hidden(note_id, true);
    }
    let _ = app.emit("notes-changed", ());
    Ok(())
}

pub fn close_note_window_permanently(app: &AppHandle, note_id: &str) {
    let label = note_window_label(note_id);
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.destroy();
    }
}

pub fn show_all_note_windows(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let notes = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_all_notes()
        .map_err(|e| e.to_string())?;
    for note in notes {
        if !note.archived {
            let _ = open_note_window(app, db, &note);
        }
    }
    Ok(())
}

pub fn hide_all_note_windows(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let notes = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_all_notes()
        .map_err(|e| e.to_string())?;
    for note in notes {
        if !note.archived {
            let _ = hide_note_window(app, db, &note.id);
        }
    }
    Ok(())
}

pub fn toggle_note_always_on_top(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    note_id: &str,
) -> Result<bool, String> {
    let next_state = {
        let guard = db.lock().map_err(|e| e.to_string())?;
        let current = guard
            .get_note(note_id)
            .map_err(|e| e.to_string())?
            .map(|n| n.always_on_top)
            .unwrap_or(false);
        let toggled = !current;
        guard
            .set_note_always_on_top(note_id, toggled)
            .map_err(|e| e.to_string())?;
        toggled
    };

    let label = note_window_label(note_id);
    if let Some(win) = app.get_webview_window(&label) {
        win.set_always_on_top(next_state)
            .map_err(|e| e.to_string())?;
    }
    let _ = app.emit("notes-changed", ());
    Ok(next_state)
}

pub fn set_note_shaded(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    note_id: &str,
    shaded: bool,
) -> Result<(), String> {
    let (width, saved_height) = {
        let guard = db.lock().map_err(|e| e.to_string())?;
        guard
            .set_note_shaded(note_id, shaded)
            .map_err(|e| e.to_string())?;
        let note = guard.get_note(note_id).map_err(|e| e.to_string())?;
        note.map(|n| (n.width.max(240) as f64, n.height.max(180) as f64))
            .unwrap_or((320.0, 360.0))
    };

    let label = note_window_label(note_id);
    if let Some(win) = app.get_webview_window(&label) {
        let target_h = if shaded { SHADED_HEIGHT } else { saved_height };
        let _ = win.set_size(Size::Logical(LogicalSize::new(width, target_h)));
    }
    let _ = app.emit("notes-changed", ());
    Ok(())
}

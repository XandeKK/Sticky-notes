use crate::db::Database;
use crate::linux_wm::{
    cleanup_window_surface, configure_sidebar_window, configure_sticky_note_window,
    describe_alt_tab_behavior, is_wayland_session, reinforce_skip_switcher_post_show,
};
use crate::models::{AppPreferences, StickyNote, SystemInfo};
use crate::plasma_wayland::PlasmaWindowRole;
use std::env;
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const SHADED_HEIGHT: f64 = 42.0;
pub const SIDEBAR_LABEL: &str = "sidebar";
pub const SIDEBAR_COLLAPSED_WIDTH: f64 = 44.0;
pub const SIDEBAR_DEFAULT_HEIGHT: f64 = 480.0;

pub fn note_window_label(note_id: &str) -> String {
    format!("sticky-{}", note_id)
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
        alt_tab_behavior: describe_alt_tab_behavior(),
    }
}

/// Computes logical (x, y, height) for anchoring the Desktop Edge Sidebar to the left or right
/// edge of the primary monitor, vertically centered plus the user's configured vertical offset.
fn compute_sidebar_bounds(
    window: &WebviewWindow,
    prefs: &AppPreferences,
    target_width: f64,
) -> Option<(f64, f64, f64)> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;

    let scale = monitor.scale_factor();
    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let mon_x = mon_pos.x as f64 / scale;
    let mon_y = mon_pos.y as f64 / scale;
    let mon_w = mon_size.width as f64 / scale;
    let mon_h = mon_size.height as f64 / scale;

    let height = SIDEBAR_DEFAULT_HEIGHT.min((mon_h - 64.0).max(280.0));
    let x = if prefs.sidebar_position == "left" {
        mon_x
    } else {
        (mon_x + mon_w - target_width).max(mon_x)
    };

    let centered_y = mon_y + (mon_h - height) / 2.0 + (prefs.sidebar_vertical_offset as f64);
    let min_y = mon_y + 16.0;
    let max_y = (mon_y + mon_h - height - 16.0).max(min_y);
    let y = centered_y.clamp(min_y, max_y);

    Some((x, y, height))
}

/// Opens or focuses the Main Notes Manager window and optionally navigates to a specific tab.
pub fn open_manager_window(app: &AppHandle, tab: Option<String>) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        if let Some(target_tab) = tab {
            let _ = app.emit("navigate-manager-tab", target_tab);
        }
    }
    Ok(())
}

/// Spawns or updates the discreet Desktop Edge Sidebar window.
/// Independent of the Main Manager window and individual sticky notes.
pub fn open_sidebar_window(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    if !prefs.sidebar_enabled {
        hide_sidebar_window(app);
        return Ok(());
    }

    let expanded = prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let target_width = if expanded {
        prefs.sidebar_width.clamp(220, 380) as f64
    } else {
        SIDEBAR_COLLAPSED_WIDTH
    };

    if let Some(existing) = app.get_webview_window(SIDEBAR_LABEL) {
        let _ = existing.show();
        reinforce_skip_switcher_post_show(&existing, PlasmaWindowRole::Sidebar);
        apply_sidebar_geometry(&existing, &prefs, target_width);
        let _ = app.emit("sidebar-state-changed", expanded);
        return Ok(());
    }

    let url = WebviewUrl::App("sidebar.html".into());
    let mut builder = WebviewWindowBuilder::new(app, SIDEBAR_LABEL, url)
        .title("Smart Sticky Notes Sidebar")
        .inner_size(target_width, SIDEBAR_DEFAULT_HEIGHT)
        .min_inner_size(SIDEBAR_COLLAPSED_WIDTH, 260.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .focused(false)
        .visible(false);

    // On X11, use Tauri's skip_taskbar + EWMH DOCK hints; on Wayland, native
    // `org_kde_plasma_shell` handles both `set_skip_taskbar(1)` and `set_skip_switcher(1)`.
    if !is_wayland_session() {
        builder = builder.skip_taskbar(true);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    // Configure native Wayland org_kde_plasma_shell hooks (or X11 DOCK/EWMH hints before map)
    configure_sidebar_window(&window);

    // Anchor flush to the right or left desktop edge on X11
    apply_sidebar_geometry(&window, &prefs, target_width);

    let _ = window.show();
    reinforce_skip_switcher_post_show(&window, PlasmaWindowRole::Sidebar);

    // Closing the sidebar hides it without closing any notes or quitting the app
    let win_clone = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = win_clone.hide();
        }
    });

    Ok(())
}

fn apply_sidebar_geometry(window: &WebviewWindow, prefs: &AppPreferences, target_width: f64) {
    if let Some((x, y, height)) = compute_sidebar_bounds(window, prefs, target_width) {
        let _ = window.set_size(Size::Logical(LogicalSize::new(target_width, height)));
        if !is_wayland_session() {
            let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
        }
    } else {
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            target_width,
            SIDEBAR_DEFAULT_HEIGHT,
        )));
    }
}

pub fn hide_sidebar_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let _ = win.hide();
    }
}

pub fn toggle_sidebar_window(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            return Ok(());
        }
    }
    // Ensure sidebar_enabled is respected if user explicitly toggles it on from tray
    if let Ok(guard) = db.lock() {
        if let Ok(mut prefs) = guard.get_preferences() {
            if !prefs.sidebar_enabled {
                prefs.sidebar_enabled = true;
                let _ = guard.save_preferences(&prefs);
            }
        }
    }
    open_sidebar_window(app, db)
}

/// Smoothly resizes & re-anchors the native Desktop Sidebar window when hovering/clicking
/// without polling mouse coordinates in the background.
pub fn set_sidebar_expanded(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    expanded: bool,
) -> Result<(), String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    let effective_expanded = expanded || prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let target_width = if effective_expanded {
        prefs.sidebar_width.clamp(220, 380) as f64
    } else {
        SIDEBAR_COLLAPSED_WIDTH
    };

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        apply_sidebar_geometry(&win, &prefs, target_width);
    }
    Ok(())
}

/// Live-applies updated sidebar preferences (enabled, left/right side, width, vertical offset, pin).
pub fn apply_sidebar_preferences(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    if !prefs.sidebar_enabled {
        hide_sidebar_window(app);
        return Ok(());
    }

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let expanded = prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
        let target_width = if expanded {
            prefs.sidebar_width.clamp(220, 380) as f64
        } else {
            SIDEBAR_COLLAPSED_WIDTH
        };
        apply_sidebar_geometry(&win, &prefs, target_width);
        let _ = win.show();
        reinforce_skip_switcher_post_show(&win, PlasmaWindowRole::Sidebar);
    } else {
        open_sidebar_window(app, db)?;
    }
    Ok(())
}

/// Spawns or focuses an independent native floating Linux desktop window for a sticky note.
/// Excluded from ALT+TAB switchers via native Linux UTILITY + SKIP_TASKBAR + SKIP_PAGER hints.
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

    // If the note already has a native window, focus & raise it instead of duplicating
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        reinforce_skip_switcher_post_show(&existing, PlasmaWindowRole::StickyNote);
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
        .always_on_top(note.always_on_top)
        .visible(false);

    // X11 supports exact absolute screen coordinates & EWMH skip_taskbar;
    // Wayland delegates placement to the compositor and applies `org_kde_plasma_shell`
    // (`set_skip_taskbar(1)` + `set_skip_switcher(1)`) once the `wl_surface` maps.
    if !is_wayland_session() {
        builder = builder
            .skip_taskbar(true)
            .position(note.x.max(0) as f64, note.y.max(0) as f64);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    // Configure native Wayland org_kde_plasma_shell hooks (or X11 UTILITY/EWMH hints before map)
    configure_sticky_note_window(&window);

    let _ = window.show();
    reinforce_skip_switcher_post_show(&window, PlasmaWindowRole::StickyNote);
    let _ = window.set_focus();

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
            // Closing a floating sticky note hides it without deleting its content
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
    cleanup_window_surface(&label);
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

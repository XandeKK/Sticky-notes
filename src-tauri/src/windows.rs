use crate::db::Database;
use crate::linux_wm::{
    cleanup_window_surface, configure_sidebar_window, configure_sticky_note_window,
    describe_alt_tab_behavior, describe_sidebar_position_status, install_sidebar_native_hooks,
    is_wayland_session, position_sidebar_window, reinforce_skip_switcher_post_show,
};
use crate::models::{AppPreferences, MonitorInfo, StickyNote, SystemInfo};
use crate::plasma_wayland::PlasmaWindowRole;
use std::env;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, Size, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const SHADED_HEIGHT: f64 = 42.0;
pub const SIDEBAR_LABEL: &str = "sidebar";
pub const SIDEBAR_MIN_COLLAPSED_WIDTH: f64 = 14.0;
pub const SIDEBAR_DEFAULT_HEIGHT: f64 = 480.0;

/// Tracks whether the sidebar is currently expanded so monitor changes and live preference
/// updates preserve the user's current expanded/collapsed state.
static SIDEBAR_EXPANDED_STATE: AtomicBool = AtomicBool::new(false);

pub fn note_window_label(note_id: &str) -> String {
    format!("sticky-{}", note_id)
}

fn display_server_name() -> String {
    if is_wayland_session() {
        "Wayland".to_string()
    } else if env::var("DISPLAY").is_ok() {
        "X11".to_string()
    } else {
        "Unknown".to_string()
    }
}

fn monitor_to_info(index: usize, m: &Monitor, primary: Option<&Monitor>) -> MonitorInfo {
    let name = m
        .name()
        .cloned()
        .unwrap_or_else(|| format!("Monitor {}", index + 1));
    let scale = m.scale_factor().max(0.5);
    let pos = m.position();
    let size = m.size();
    let is_primary = primary
        .map(|p| p.name() == m.name() && p.position() == m.position() && p.size() == m.size())
        .unwrap_or(index == 0);

    MonitorInfo {
        name,
        index,
        is_primary,
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        logical_x: (pos.x as f64 / scale).round() as i32,
        logical_y: (pos.y as f64 / scale).round() as i32,
        logical_width: (size.width as f64 / scale).round().max(1.0) as u32,
        logical_height: (size.height as f64 / scale).round().max(1.0) as u32,
        scale_factor: scale,
    }
}

pub fn collect_monitors(app: &AppHandle) -> Vec<MonitorInfo> {
    let Some(ref_win) = app
        .get_webview_window(SIDEBAR_LABEL)
        .or_else(|| app.get_webview_window("main"))
    else {
        return Vec::new();
    };

    let primary = ref_win.primary_monitor().ok().flatten();
    let Ok(list) = ref_win.available_monitors() else {
        return primary
            .as_ref()
            .map(|m| vec![monitor_to_info(0, m, primary.as_ref())])
            .unwrap_or_default();
    };

    list.iter()
        .enumerate()
        .map(|(idx, m)| monitor_to_info(idx, m, primary.as_ref()))
        .collect()
}

pub fn collect_system_info(app: &AppHandle, db_path: String) -> SystemInfo {
    let desktop_env = env::var("XDG_CURRENT_DESKTOP")
        .or_else(|_| env::var("DESKTOP_SESSION"))
        .unwrap_or_else(|_| "Linux Desktop".to_string());
    SystemInfo {
        display_server: display_server_name(),
        desktop_env,
        db_path,
        alt_tab_behavior: describe_alt_tab_behavior(),
        sidebar_position_status: describe_sidebar_position_status(),
        monitors: collect_monitors(app),
    }
}

struct ComputedSidebarBounds {
    monitor: MonitorInfo,
    target_x: i32,
    target_y: i32,
    target_width: f64,
    target_height: f64,
}

fn select_sidebar_monitor(window: &WebviewWindow, prefs: &AppPreferences) -> Option<MonitorInfo> {
    let primary = window.primary_monitor().ok().flatten();
    let available = window.available_monitors().unwrap_or_default();

    if !prefs.sidebar_monitor.is_empty() && prefs.sidebar_monitor != "primary" {
        for (idx, m) in available.iter().enumerate() {
            if let Some(name) = m.name() {
                if name == &prefs.sidebar_monitor {
                    return Some(monitor_to_info(idx, m, primary.as_ref()));
                }
            }
        }
        eprintln!(
            "[sidebar-pos] Configured monitor '{}' not currently connected; falling back to primary monitor.",
            prefs.sidebar_monitor
        );
    }

    if let Some(ref p) = primary {
        let idx = available
            .iter()
            .position(|m| m.name() == p.name() && m.position() == p.position())
            .unwrap_or(0);
        return Some(monitor_to_info(idx, p, primary.as_ref()));
    }

    if let Ok(Some(cur)) = window.current_monitor() {
        return Some(monitor_to_info(0, &cur, None));
    }

    available
        .first()
        .map(|m| monitor_to_info(0, m, primary.as_ref()))
}

fn effective_sidebar_width(prefs: &AppPreferences, expanded: bool) -> f64 {
    if expanded || prefs.sidebar_pinned || !prefs.sidebar_auto_hide {
        prefs.sidebar_width.clamp(220, 400) as f64
    } else {
        prefs.sidebar_collapsed_width.clamp(14, 64) as f64
    }
}

/// Computes strictly clamped logical `(x, y, width, height)` for anchoring the Desktop Edge
/// Sidebar to the chosen monitor, screen edge, horizontal style, edge offset, and vertical alignment.
fn compute_sidebar_bounds(
    window: &WebviewWindow,
    prefs: &AppPreferences,
    desired_width: f64,
) -> Option<ComputedSidebarBounds> {
    let monitor = select_sidebar_monitor(window, prefs)?;

    let mon_x = monitor.logical_x as f64;
    let mon_y = monitor.logical_y as f64;
    let mon_w = monitor.logical_width as f64;
    let mon_h = monitor.logical_height as f64;

    let max_width = (mon_w - 24.0).max(SIDEBAR_MIN_COLLAPSED_WIDTH);
    let target_width = desired_width.clamp(SIDEBAR_MIN_COLLAPSED_WIDTH, max_width);
    let target_height = SIDEBAR_DEFAULT_HEIGHT.min((mon_h - 32.0).max(260.0));

    let raw_edge_offset = prefs.sidebar_edge_offset.clamp(0, 64) as f64;
    let edge_offset = if prefs.sidebar_horizontal_align == "floating" && raw_edge_offset == 0.0 {
        12.0
    } else {
        raw_edge_offset
    };

    let raw_x = if prefs.sidebar_position == "left" {
        mon_x + edge_offset
    } else {
        mon_x + mon_w - target_width - edge_offset
    };
    let min_x = mon_x;
    let max_x = (mon_x + mon_w - target_width).max(min_x);
    let target_x = raw_x.clamp(min_x, max_x).round() as i32;

    let vert_offset = prefs.sidebar_vertical_offset.clamp(-300, 300) as f64;
    let raw_y = match prefs.sidebar_vertical_align.as_str() {
        "top" => mon_y + 16.0 + vert_offset,
        "bottom" => mon_y + mon_h - target_height - 16.0 + vert_offset,
        _ => mon_y + (mon_h - target_height) / 2.0 + vert_offset, // "center"
    };
    let min_y = mon_y;
    let max_y = (mon_y + mon_h - target_height).max(min_y);
    let target_y = raw_y.clamp(min_y, max_y).round() as i32;

    Some(ComputedSidebarBounds {
        monitor,
        target_x,
        target_y,
        target_width,
        target_height,
    })
}

/// Applies native size and screen-edge position to the sidebar window with comprehensive
/// diagnostic logging and anti-flicker sequencing for right-edge expansion/collapse.
fn apply_sidebar_geometry(
    window: &WebviewWindow,
    prefs: &AppPreferences,
    desired_width: f64,
    reason: &str,
) -> Result<String, String> {
    let display_server = display_server_name();
    let win_scale = window.scale_factor().unwrap_or(1.0).max(0.5);

    let current_size_logical = window
        .inner_size()
        .ok()
        .map(|s| (s.width as f64 / win_scale, s.height as f64 / win_scale));
    let current_pos_physical = window.outer_position().ok().map(|p| (p.x, p.y));

    let Some(bounds) = compute_sidebar_bounds(window, prefs, desired_width) else {
        let msg = "Unable to resolve active monitor for sidebar positioning.".to_string();
        eprintln!("[sidebar-pos] ERROR ({}): {}", reason, msg);
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            desired_width,
            SIDEBAR_DEFAULT_HEIGHT,
        )));
        return Err(msg);
    };

    let cur_w = current_size_logical.map(|(w, _)| w).unwrap_or(0.0);
    let cur_h = current_size_logical.map(|(_, h)| h).unwrap_or(0.0);
    let cur_pos_str = current_pos_physical
        .map(|(px, py)| {
            format!(
                "({}, {}) physical / ({}, {}) logical",
                px,
                py,
                (px as f64 / win_scale).round() as i32,
                (py as f64 / win_scale).round() as i32
            )
        })
        .unwrap_or_else(|| "unavailable (Wayland xdg-shell does not expose global pos)".to_string());

    eprintln!(
        "[sidebar-pos] ({}) display={} | monitor='{}' (idx={}, primary={}) physical={}x{}@({},{}) logical={}x{}@({},{}) scale={:.2} | sidebar current={:.0}x{:.0} @ {} -> target={:.0}x{:.0} @ ({},{}) [edge={}, hAlign={}, vAlign={}, edgeOffset={}, vOffset={}]",
        reason,
        display_server,
        bounds.monitor.name,
        bounds.monitor.index,
        bounds.monitor.is_primary,
        bounds.monitor.width,
        bounds.monitor.height,
        bounds.monitor.x,
        bounds.monitor.y,
        bounds.monitor.logical_width,
        bounds.monitor.logical_height,
        bounds.monitor.logical_x,
        bounds.monitor.logical_y,
        bounds.monitor.scale_factor,
        cur_w,
        cur_h,
        cur_pos_str,
        bounds.target_width,
        bounds.target_height,
        bounds.target_x,
        bounds.target_y,
        prefs.sidebar_position,
        prefs.sidebar_horizontal_align,
        prefs.sidebar_vertical_align,
        prefs.sidebar_edge_offset,
        prefs.sidebar_vertical_offset,
    );

    let is_right_edge = prefs.sidebar_position != "left";
    let widening = bounds.target_width > cur_w + 1.0;
    let shrinking = bounds.target_width + 1.0 < cur_w;

    // Anti-flicker sequencing on the right screen edge:
    // - When widening (e.g. 44px -> 280px), widen FIRST so the mouse cursor inside the right
    //   activation strip stays inside the window, then shift `x` left to anchor flush to the edge.
    // - When shrinking (280px -> 44px), shift `x` right FIRST, then shrink width.
    let pos_result = if is_right_edge && widening {
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            bounds.target_width,
            bounds.target_height,
        )));
        position_sidebar_window(window, bounds.target_x, bounds.target_y)
    } else if is_right_edge && shrinking {
        let res = position_sidebar_window(window, bounds.target_x, bounds.target_y);
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            bounds.target_width,
            bounds.target_height,
        )));
        res
    } else {
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            bounds.target_width,
            bounds.target_height,
        )));
        position_sidebar_window(window, bounds.target_x, bounds.target_y)
    };

    match &pos_result {
        Ok(detail) => {
            eprintln!("[sidebar-pos] Positioning SUCCESS ({}): {}", reason, detail);
        }
        Err(err) => {
            eprintln!("[sidebar-pos] Positioning FAILED ({}): {}", reason, err);
        }
    }

    pos_result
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
    SIDEBAR_EXPANDED_STATE.store(expanded, Ordering::SeqCst);
    let target_width = effective_sidebar_width(&prefs, expanded);

    if let Some(existing) = app.get_webview_window(SIDEBAR_LABEL) {
        let _ = existing.show();
        reinforce_skip_switcher_post_show(&existing, PlasmaWindowRole::Sidebar);
        let _ = apply_sidebar_geometry(&existing, &prefs, target_width, "open_existing_sidebar");
        let _ = app.emit("sidebar-state-changed", expanded);
        return Ok(());
    }

    let url = WebviewUrl::App("sidebar.html".into());
    let mut builder = WebviewWindowBuilder::new(app, SIDEBAR_LABEL, url)
        .title("Smart Sticky Notes Sidebar")
        .inner_size(target_width, SIDEBAR_DEFAULT_HEIGHT)
        .min_inner_size(SIDEBAR_MIN_COLLAPSED_WIDTH, 240.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .focused(false)
        .visible(false);

    // On X11, use Tauri's skip_taskbar + EWMH DOCK hints; on Wayland, native
    // `org_kde_plasma_shell` handles `set_skip_taskbar(1)`, `set_skip_switcher(1)`,
    // and `set_position(x, y)`.
    if !is_wayland_session() {
        builder = builder.skip_taskbar(true);
    }

    let window = builder.build().map_err(|e| e.to_string())?;

    // Configure native Wayland org_kde_plasma_shell hooks (or X11 DOCK/EWMH hints before map)
    configure_sidebar_window(&window);

    // Compute and queue/apply initial screen-edge position before mapping so KWin places
    // the sidebar directly at the chosen edge on its very first frame.
    let _ = apply_sidebar_geometry(&window, &prefs, target_width, "initial_sidebar_launch");

    let _ = window.show();
    reinforce_skip_switcher_post_show(&window, PlasmaWindowRole::Sidebar);

    // Install native GTK3 pointer crossing + GDK monitor/resolution change listeners
    let app_for_screen = app.clone();
    let db_for_screen = Arc::clone(db);
    install_sidebar_native_hooks(&window, move || {
        let _ = reposition_sidebar_window(&app_for_screen, &db_for_screen, "screen_change");
    });

    // Closing the sidebar hides it without closing notes or quitting; scale factor changes re-anchor it.
    let win_clone = window.clone();
    let app_for_events = app.clone();
    let db_for_events = Arc::clone(db);
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = win_clone.hide();
        }
        WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
            eprintln!(
                "[sidebar-pos] Sidebar ScaleFactorChanged (scale={:.2}); recalculating position...",
                scale_factor
            );
            let _ = reposition_sidebar_window(
                &app_for_events,
                &db_for_events,
                "scale_factor_changed",
            );
        }
        _ => {}
    });

    Ok(())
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

/// Smoothly resizes & re-anchors the native Desktop Sidebar window when hovering/clicking/collapsing.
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
    SIDEBAR_EXPANDED_STATE.store(effective_expanded, Ordering::SeqCst);
    let target_width = effective_sidebar_width(&prefs, effective_expanded);

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let reason = if effective_expanded {
            "sidebar_expand"
        } else {
            "sidebar_collapse"
        };
        let _ = apply_sidebar_geometry(&win, &prefs, target_width, reason);
    }
    Ok(())
}

/// Recalculates and re-applies the native sidebar screen position and dimensions immediately.
/// Returns the real native positioning outcome (never fakes success if rejected by compositor).
pub fn reposition_sidebar_window(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    reason: &str,
) -> Result<String, String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    if !prefs.sidebar_enabled {
        return Ok("Sidebar is currently disabled.".to_string());
    }

    let expanded =
        SIDEBAR_EXPANDED_STATE.load(Ordering::SeqCst) || prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let target_width = effective_sidebar_width(&prefs, expanded);

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        apply_sidebar_geometry(&win, &prefs, target_width, reason)
    } else {
        open_sidebar_window(app, db)?;
        Ok(describe_sidebar_position_status())
    }
}

/// Live-applies updated sidebar preferences (enabled, monitor, side, alignments, offsets, widths,
/// auto-hide, pin) immediately to the native sidebar window.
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
        let expanded = if prefs.sidebar_pinned || !prefs.sidebar_auto_hide {
            true
        } else {
            SIDEBAR_EXPANDED_STATE.load(Ordering::SeqCst)
        };
        SIDEBAR_EXPANDED_STATE.store(expanded, Ordering::SeqCst);
        let target_width = effective_sidebar_width(&prefs, expanded);
        let _ = apply_sidebar_geometry(&win, &prefs, target_width, "preferences_updated");
        let _ = win.show();
        reinforce_skip_switcher_post_show(&win, PlasmaWindowRole::Sidebar);
    } else {
        open_sidebar_window(app, db)?;
    }
    Ok(())
}

/// Spawns or focuses an independent native floating Linux desktop window for a sticky note.
/// Excluded from ALT+TAB switchers via native KDE Plasma Wayland `org_kde_plasma_shell`
/// (`set_skip_taskbar(1)` + `set_skip_switcher(1)`) or X11 EWMH hints.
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

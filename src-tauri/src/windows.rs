use crate::db::Database;
use crate::linux_wm::{
    cleanup_window_surface, configure_sidebar_window, configure_sticky_note_window,
    describe_alt_tab_behavior, describe_sidebar_position_status, hide_sidebar_native,
    install_sidebar_native_hooks, is_wayland_session, reinforce_skip_switcher_post_show,
    resize_and_position_sidebar_native,
};
use crate::models::{AppPreferences, MonitorInfo, SidebarGeometrySnapshot, StickyNote, SystemInfo};
use crate::plasma_wayland::PlasmaWindowRole;
use std::env;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, Monitor, Size, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const SHADED_HEIGHT: f64 = 42.0;
pub const SIDEBAR_LABEL: &str = "sidebar";
pub const SIDEBAR_MIN_COLLAPSED_WIDTH: f64 = 14.0;
pub const SIDEBAR_DEFAULT_HEIGHT: f64 = 480.0;

/// Single authoritative visibility state for the Desktop Edge Sidebar.
/// Clearly distinguishes between completely hidden (`Hidden`), temporarily collapsed to the
/// activation strip (`Collapsed`), and expanded/pinned (`Expanded`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SidebarVisibility {
    Hidden,
    Collapsed,
    Expanded,
}

impl SidebarVisibility {
    pub fn as_str(self) -> &'static str {
        match self {
            SidebarVisibility::Hidden => "hidden",
            SidebarVisibility::Collapsed => "collapsed",
            SidebarVisibility::Expanded => "expanded",
        }
    }

    pub fn is_visible(self) -> bool {
        !matches!(self, SidebarVisibility::Hidden)
    }

    pub fn is_expanded(self) -> bool {
        matches!(self, SidebarVisibility::Expanded)
    }
}

#[derive(Debug, Clone, Copy)]
struct SidebarRuntimeState {
    visibility: SidebarVisibility,
    /// True when the user explicitly hid the sidebar via the Toggle button or window close,
    /// preventing unrelated preference updates from unexpectedly popping the sidebar back up.
    manually_hidden: bool,
    /// Last confirmed native GTK/window width (logical px) reported after resize completion.
    last_native_width: i32,
}

static SIDEBAR_STATE: OnceLock<Mutex<SidebarRuntimeState>> = OnceLock::new();

/// Monotonic sequence number for all sidebar show/hide/resize/reposition operations so an older
/// queued GTK main-thread or idle closure can never override a newer transition.
static SIDEBAR_RESIZE_SEQ: AtomicU64 = AtomicU64::new(0);

fn sidebar_state_mutex() -> &'static Mutex<SidebarRuntimeState> {
    SIDEBAR_STATE.get_or_init(|| {
        Mutex::new(SidebarRuntimeState {
            visibility: SidebarVisibility::Hidden,
            manually_hidden: false,
            last_native_width: 0,
        })
    })
}

pub fn get_sidebar_visibility() -> SidebarVisibility {
    sidebar_state_mutex()
        .lock()
        .map(|g| g.visibility)
        .unwrap_or(SidebarVisibility::Hidden)
}

pub fn record_sidebar_native_width(width: i32) {
    if let Ok(mut guard) = sidebar_state_mutex().lock() {
        guard.last_native_width = width;
    }
}

pub fn get_sidebar_state_json(db: &Arc<Mutex<Database>>) -> serde_json::Value {
    let rt = get_sidebar_runtime_state();
    let seq = SIDEBAR_RESIZE_SEQ.load(Ordering::SeqCst);
    let prefs = db
        .lock()
        .ok()
        .and_then(|g| g.get_preferences().ok())
        .unwrap_or_default();
    let target_width = effective_sidebar_width(&prefs, rt.visibility.is_expanded()).round() as i32;
    serde_json::json!({
        "visibility": rt.visibility.as_str(),
        "expanded": rt.visibility.is_expanded(),
        "visible": rt.visibility.is_visible(),
        "pinned": prefs.sidebar_pinned,
        "autoHide": prefs.sidebar_auto_hide,
        "nativeWidth": rt.last_native_width,
        "targetWidth": target_width,
        "seq": seq
    })
}

fn get_sidebar_runtime_state() -> SidebarRuntimeState {
    sidebar_state_mutex()
        .lock()
        .map(|g| *g)
        .unwrap_or(SidebarRuntimeState {
            visibility: SidebarVisibility::Hidden,
            manually_hidden: false,
            last_native_width: 0,
        })
}

fn set_sidebar_runtime_state(
    visibility: SidebarVisibility,
    manually_hidden: bool,
) -> SidebarVisibility {
    match sidebar_state_mutex().lock() {
        Ok(mut guard) => {
            let prev = guard.visibility;
            guard.visibility = visibility;
            guard.manually_hidden = manually_hidden;
            prev
        }
        Err(_) => SidebarVisibility::Hidden,
    }
}

fn emit_sidebar_state_changed(
    app: &AppHandle,
    visibility: SidebarVisibility,
    pinned: bool,
    seq: u64,
) {
    let native_width = get_sidebar_runtime_state().last_native_width;
    let _ = app.emit(
        "sidebar-state-changed",
        serde_json::json!({
            "visibility": visibility.as_str(),
            "expanded": visibility.is_expanded(),
            "visible": visibility.is_visible(),
            "pinned": pinned,
            "nativeWidth": native_width,
            "seq": seq
        }),
    );
}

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

/// Applies authoritative native size and screen-edge position (and optionally shows the window)
/// on the GTK main thread with monotonic sequence protection (`SIDEBAR_RESIZE_SEQ`).
fn apply_sidebar_geometry(
    window: &WebviewWindow,
    prefs: &AppPreferences,
    expanded: bool,
    show_window: bool,
    reason: &str,
) -> Result<SidebarGeometrySnapshot, String> {
    let display_server = display_server_name();
    let win_scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let configured_collapsed_w = prefs.sidebar_collapsed_width.clamp(14, 64);
    let configured_expanded_w = prefs.sidebar_width.clamp(220, 400);
    let desired_width = effective_sidebar_width(prefs, expanded);
    let state_label = if expanded { "expanded" } else { "collapsed" };

    let current_size_logical = window
        .inner_size()
        .ok()
        .map(|s| (s.width as f64 / win_scale, s.height as f64 / win_scale));
    let current_pos_physical = window.outer_position().ok().map(|p| (p.x, p.y));

    let cur_w = current_size_logical.map(|(w, _)| w).unwrap_or(0.0);
    let cur_h = current_size_logical.map(|(_, h)| h).unwrap_or(0.0);
    let actual_width_before = cur_w.round() as i32;

    let Some(bounds) = compute_sidebar_bounds(window, prefs, desired_width) else {
        let msg = "Unable to resolve active monitor for sidebar positioning.".to_string();
        eprintln!("[sidebar-pos] ERROR ({}): {}", reason, msg);
        let fallback_size = Size::Logical(LogicalSize::new(desired_width, SIDEBAR_DEFAULT_HEIGHT));
        let _ = window.set_min_size(Some(fallback_size));
        let _ = window.set_max_size(Some(fallback_size));
        let _ = window.set_size(fallback_size);
        if show_window {
            let _ = window.show();
            reinforce_skip_switcher_post_show(window, PlasmaWindowRole::Sidebar);
        }
        return Err(msg);
    };

    let seq = SIDEBAR_RESIZE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;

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
        "[sidebar-pos] seq={} ({}) state={} show={} pinned={} autoHide={} | display={} | monitor='{}' (idx={}, primary={}) physical={}x{}@({},{}) logical={}x{}@({},{}) scale={:.2} | cfgCollapsed={}px cfgExpanded={}px | before={:.0}x{:.0} @ {} -> target={:.0}x{:.0} @ ({},{}) [edge={}, hAlign={}, vAlign={}, edgeOffset={}, vOffset={}]",
        seq,
        reason,
        state_label,
        show_window,
        prefs.sidebar_pinned,
        prefs.sidebar_auto_hide,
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
        configured_collapsed_w,
        configured_expanded_w,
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

    resize_and_position_sidebar_native(
        window,
        bounds.target_width,
        bounds.target_height,
        bounds.target_x,
        bounds.target_y,
        expanded,
        show_window,
        configured_collapsed_w,
        configured_expanded_w,
        seq,
        &SIDEBAR_RESIZE_SEQ,
        reason.to_string(),
    );

    Ok(SidebarGeometrySnapshot {
        expanded,
        configured_collapsed_width: configured_collapsed_w,
        configured_expanded_width: configured_expanded_w,
        actual_width_before,
        target_width: bounds.target_width.round() as i32,
        target_height: bounds.target_height.round() as i32,
        target_x: bounds.target_x,
        target_y: bounds.target_y,
        seq,
        position_status: describe_sidebar_position_status(),
    })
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

/// Spawns or shows the discreet Desktop Edge Sidebar window using the single authoritative
/// visibility state. Independent of the Main Manager window and individual sticky notes.
pub fn open_sidebar_window(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    if !prefs.sidebar_enabled {
        hide_sidebar_with_reason(app, "disabled_in_prefs", false);
        return Ok(());
    }

    let expanded = prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let target_vis = if expanded {
        SidebarVisibility::Expanded
    } else {
        SidebarVisibility::Collapsed
    };
    let prev_vis = set_sidebar_runtime_state(target_vis, false);
    let target_width = effective_sidebar_width(&prefs, expanded);

    eprintln!(
        "[sidebar-lifecycle] open_sidebar_window: {} -> {} (pinned={}, auto_hide={}, target_w={:.0}px)",
        prev_vis.as_str(),
        target_vis.as_str(),
        prefs.sidebar_pinned,
        prefs.sidebar_auto_hide,
        target_width
    );

    if let Some(existing) = app.get_webview_window(SIDEBAR_LABEL) {
        let seq = match apply_sidebar_geometry(
            &existing,
            &prefs,
            expanded,
            true,
            "show_existing_sidebar",
        ) {
            Ok(snap) => snap.seq,
            Err(_) => SIDEBAR_RESIZE_SEQ.load(Ordering::SeqCst),
        };
        emit_sidebar_state_changed(app, target_vis, prefs.sidebar_pinned, seq);
        return Ok(());
    }

    let url = WebviewUrl::App("sidebar.html".into());
    // NOTE: Keep `.resizable(true)` with matching `min_inner_size == max_inner_size == target`.
    // On GTK3 Wayland, `gtk_window_set_resizable(FALSE)` causes `gtk_window_resize()` to be
    // ignored when shrinking a window back down to the collapsed strip width, whereas matching
    // min/max xdg_toplevel bounds lock out user dragging while letting programmatic shrinks work.
    let mut builder = WebviewWindowBuilder::new(app, SIDEBAR_LABEL, url)
        .title("Smart Sticky Notes Sidebar")
        .inner_size(target_width, SIDEBAR_DEFAULT_HEIGHT)
        .min_inner_size(target_width, SIDEBAR_DEFAULT_HEIGHT)
        .max_inner_size(target_width, SIDEBAR_DEFAULT_HEIGHT)
        .resizable(true)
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

    // 1. Register native Wayland org_kde_plasma_shell map/unmap/destroy hooks BEFORE `show()`
    //    so GTK's `connect_map` binds the `wl_surface` on its very first frame without ever
    //    calling `window_handle()` before the surface exists.
    configure_sidebar_window(&window);

    // 2. Install native GTK3 pointer crossing + GDK monitor/resolution change listeners BEFORE `show()`.
    let app_for_screen = app.clone();
    let db_for_screen = Arc::clone(db);
    install_sidebar_native_hooks(&window, move || {
        let _ = reposition_sidebar_window(&app_for_screen, &db_for_screen, "screen_change");
    });

    // 3. Closing the sidebar hides it via the authoritative lifecycle path; scale factor changes re-anchor it.
    let app_for_events = app.clone();
    let db_for_events = Arc::clone(db);
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide_sidebar_with_reason(&app_for_events, "window_close_requested", true);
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

    // 4. Queue initial screen-edge position, enforce exact native dimensions, and call `show()`
    //    atomically on the GTK main thread (FIFO after hooks above).
    let seq = match apply_sidebar_geometry(
        &window,
        &prefs,
        expanded,
        true,
        "initial_sidebar_launch",
    ) {
        Ok(snap) => snap.seq,
        Err(_) => SIDEBAR_RESIZE_SEQ.load(Ordering::SeqCst),
    };
    emit_sidebar_state_changed(app, target_vis, prefs.sidebar_pinned, seq);

    Ok(())
}

fn hide_sidebar_with_reason(app: &AppHandle, reason: &str, manual: bool) {
    // Advance sequence number first so any in-flight expand/collapse/idle GTK pass is cancelled.
    let seq = SIDEBAR_RESIZE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let prev_vis = set_sidebar_runtime_state(SidebarVisibility::Hidden, manual);

    eprintln!(
        "[sidebar-lifecycle] seq={} hide_sidebar ({}): {} -> hidden (manual={})",
        seq,
        reason,
        prev_vis.as_str(),
        manual
    );

    emit_sidebar_state_changed(app, SidebarVisibility::Hidden, false, seq);

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        hide_sidebar_native(&win, seq, &SIDEBAR_RESIZE_SEQ, reason.to_string());
    }
}

pub fn hide_sidebar_window(app: &AppHandle) {
    hide_sidebar_with_reason(app, "hide_sidebar_command", true);
}

/// Deterministically toggles the Desktop Edge Sidebar using the single authoritative visibility
/// state (`hidden` <-> `collapsed`/`expanded`). Never relies on racy GTK `is_visible()` probes
/// and never panics when toggled repeatedly.
pub fn toggle_sidebar_window(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
) -> Result<String, String> {
    let current = get_sidebar_visibility();
    eprintln!(
        "[sidebar-lifecycle] toggle_sidebar_window requested (current={})",
        current.as_str()
    );

    if current.is_visible() {
        hide_sidebar_with_reason(app, "user_toggle", true);
        return Ok(SidebarVisibility::Hidden.as_str().to_string());
    }

    let mut reenabled_prefs: Option<AppPreferences> = None;
    if let Ok(guard) = db.lock() {
        if let Ok(mut prefs) = guard.get_preferences() {
            if !prefs.sidebar_enabled {
                prefs.sidebar_enabled = true;
                let _ = guard.save_preferences(&prefs);
                reenabled_prefs = Some(prefs);
            }
        }
    }
    if let Some(prefs) = reenabled_prefs {
        let _ = app.emit("preferences-changed", &prefs);
    }

    open_sidebar_window(app, db)?;
    Ok(get_sidebar_visibility().as_str().to_string())
}

/// Resizes & re-anchors the native Desktop Sidebar window when hovering/clicking/collapsing.
/// Returns the authoritative `SidebarGeometrySnapshot` so the frontend CSS stays 100% synced.
/// Safely no-ops if the sidebar is currently `Hidden` so hover/timer races can never unhide it.
pub fn set_sidebar_expanded(
    app: &AppHandle,
    db: &Arc<Mutex<Database>>,
    expanded: bool,
) -> Result<Option<SidebarGeometrySnapshot>, String> {
    let current = get_sidebar_visibility();
    if !current.is_visible() {
        eprintln!(
            "[sidebar-lifecycle] Ignoring set_sidebar_expanded({}) because sidebar visibility is 'hidden'.",
            expanded
        );
        return Ok(None);
    }

    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    let effective_expanded = expanded || prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let next_vis = if effective_expanded {
        SidebarVisibility::Expanded
    } else {
        SidebarVisibility::Collapsed
    };
    let prev_vis = set_sidebar_runtime_state(next_vis, false);

    eprintln!(
        "[sidebar-lifecycle] set_sidebar_expanded(req={}, effective={}): {} -> {} (pinned={}, auto_hide={})",
        expanded,
        effective_expanded,
        prev_vis.as_str(),
        next_vis.as_str(),
        prefs.sidebar_pinned,
        prefs.sidebar_auto_hide
    );

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let reason = if effective_expanded {
            "sidebar_expand"
        } else {
            "sidebar_collapse"
        };
        let snapshot = apply_sidebar_geometry(&win, &prefs, effective_expanded, false, reason)?;
        emit_sidebar_state_changed(app, next_vis, prefs.sidebar_pinned, snapshot.seq);
        return Ok(Some(snapshot));
    }
    Ok(None)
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

    let rt = get_sidebar_runtime_state();
    if !rt.visibility.is_visible() {
        if reason == "manual_reposition" {
            open_sidebar_window(app, db)?;
            return Ok(describe_sidebar_position_status());
        }
        eprintln!(
            "[sidebar-pos] Skipping reposition ({}): sidebar is currently hidden.",
            reason
        );
        return Ok("Sidebar is currently hidden; updated position will apply on next show.".to_string());
    }

    let expanded = rt.visibility.is_expanded() || prefs.sidebar_pinned || !prefs.sidebar_auto_hide;
    let next_vis = if expanded {
        SidebarVisibility::Expanded
    } else {
        SidebarVisibility::Collapsed
    };
    set_sidebar_runtime_state(next_vis, false);

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let snapshot = apply_sidebar_geometry(&win, &prefs, expanded, false, reason)?;
        emit_sidebar_state_changed(app, next_vis, prefs.sidebar_pinned, snapshot.seq);
        Ok(snapshot.position_status)
    } else {
        open_sidebar_window(app, db)?;
        Ok(describe_sidebar_position_status())
    }
}

/// Live-applies updated sidebar preferences (enabled, monitor, side, alignments, offsets, widths,
/// auto-hide, pin) immediately to the native sidebar window without overriding a manual Hide.
pub fn apply_sidebar_preferences(app: &AppHandle, db: &Arc<Mutex<Database>>) -> Result<(), String> {
    let prefs = db
        .lock()
        .map_err(|e| e.to_string())?
        .get_preferences()
        .map_err(|e| e.to_string())?;

    if !prefs.sidebar_enabled {
        hide_sidebar_with_reason(app, "disabled_in_prefs", false);
        return Ok(());
    }

    let rt = get_sidebar_runtime_state();
    if !rt.visibility.is_visible() {
        if rt.manually_hidden {
            eprintln!(
                "[sidebar-lifecycle] apply_sidebar_preferences: sidebar remains manually hidden."
            );
            return Ok(());
        }
        return open_sidebar_window(app, db);
    }

    if let Some(win) = app.get_webview_window(SIDEBAR_LABEL) {
        let expanded = if prefs.sidebar_pinned || !prefs.sidebar_auto_hide {
            true
        } else {
            rt.visibility.is_expanded()
        };
        let next_vis = if expanded {
            SidebarVisibility::Expanded
        } else {
            SidebarVisibility::Collapsed
        };
        set_sidebar_runtime_state(next_vis, false);
        let seq = match apply_sidebar_geometry(&win, &prefs, expanded, false, "preferences_updated")
        {
            Ok(snap) => snap.seq,
            Err(_) => SIDEBAR_RESIZE_SEQ.load(Ordering::SeqCst),
        };
        emit_sidebar_state_changed(app, next_vis, prefs.sidebar_pinned, seq);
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

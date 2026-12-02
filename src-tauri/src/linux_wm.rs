use crate::plasma_wayland::{self, PlasmaWindowRole};
use std::env;
use std::sync::{Mutex, OnceLock};
use tauri::{LogicalPosition, Position, WebviewWindow};

static LAST_X11_POSITION_STATUS: OnceLock<Mutex<String>> = OnceLock::new();

fn set_x11_position_status(msg: String) {
    let lock = LAST_X11_POSITION_STATUS
        .get_or_init(|| Mutex::new("X11: awaiting sidebar positioning.".to_string()));
    if let Ok(mut guard) = lock.lock() {
        *guard = msg;
    }
}

/// Detects whether the current Linux graphical session is running under Wayland.
pub fn is_wayland_session() -> bool {
    // Honor explicit GDK_BACKEND=x11 override (XWayland) accurately.
    if let Ok(backend) = env::var("GDK_BACKEND") {
        if backend.eq_ignore_ascii_case("x11") {
            return false;
        }
        if backend.eq_ignore_ascii_case("wayland") {
            return true;
        }
    }
    env::var("XDG_SESSION_TYPE")
        .map(|v| v.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
        || env::var("WAYLAND_DISPLAY").is_ok()
}

/// Emits a startup diagnostic log confirming Wayland vs. X11 detection and window management policy.
pub fn log_session_environment() {
    let desktop = env::var("XDG_CURRENT_DESKTOP")
        .or_else(|_| env::var("DESKTOP_SESSION"))
        .unwrap_or_else(|_| "unknown".to_string());

    if is_wayland_session() {
        eprintln!(
            "[plasma-wayland] Detected Linux Wayland session (desktop='{}', WAYLAND_DISPLAY='{}'). Sticky notes and sidebar use native org_kde_plasma_shell (set_skip_taskbar + set_skip_switcher + sidebar set_position); main window retains normal taskbar & ALT+TAB behavior.",
            desktop,
            env::var("WAYLAND_DISPLAY").unwrap_or_else(|_| "unset".to_string())
        );
    } else {
        eprintln!(
            "[linux-wm] Detected Linux X11 session (desktop='{}', DISPLAY='{}'). Sticky notes and sidebar use X11 EWMH UTILITY/DOCK + SKIP_TASKBAR + SKIP_PAGER hints; main window retains normal taskbar & ALT+TAB behavior.",
            desktop,
            env::var("DISPLAY").unwrap_or_else(|_| "unset".to_string())
        );
    }
}

/// Determines whether a window runs on Wayland without invoking `raw-window-handle`
/// (`display_handle()` / `window_handle()`) on unmapped windows or off the GTK main thread.
#[cfg(target_os = "linux")]
fn is_wayland_window(_window: &WebviewWindow) -> bool {
    is_wayland_session()
}

/// Tracks which window labels already have GTK3 Wayland `map`/`unmap`/`destroy` lifecycle hooks
/// installed so re-showing or focusing an existing window never registers duplicate handlers.
#[cfg(target_os = "linux")]
fn register_wayland_lifecycle_hooks(window: &WebviewWindow, role: PlasmaWindowRole) {
    use gtk::prelude::{GtkWindowExt, WidgetExt};
    use std::collections::HashSet;

    static HOOKED_WINDOWS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

    let label = window.label().to_string();
    if label == "main" {
        return;
    }

    let win_for_main = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(gtk_win) = win_for_main.gtk_window() else {
            eprintln!(
                "[plasma-wayland] WARNING: Could not access gtk::ApplicationWindow for '{}' ({}).",
                label,
                role.as_str()
            );
            return;
        };

        // Keep floating notes and sidebar frameless without calling X11-only EWMH hints on Wayland.
        gtk_win.set_decorated(false);

        let should_attach = {
            let set_mutex = HOOKED_WINDOWS.get_or_init(|| Mutex::new(HashSet::new()));
            match set_mutex.lock() {
                Ok(mut set) => set.insert(label.clone()),
                Err(_) => false,
            }
        };

        if should_attach {
            // On GTK3 Wayland, the native `wl_surface` is allocated inside `gtk_window_map()`
            // and destroyed whenever the window is hidden/unmapped. Scheduling `idle_add_local_once`
            // from `connect_map` runs immediately after GTK finishes creating the `wl_surface`,
            // guaranteeing we bind `org_kde_plasma_surface` to the live surface every time it maps.
            let win_for_map = win_for_main.clone();
            gtk_win.connect_map(move |_| {
                let win_idle = win_for_map.clone();
                gtk::glib::idle_add_local_once(move || {
                    plasma_wayland::apply_to_window(&win_idle, role);
                });
            });

            // Cleanly destroy the `org_kde_plasma_surface` when GTK unmaps the window so stale
            // protocol objects never linger after GTK destroys the `wl_surface`.
            let label_for_unmap = label.clone();
            gtk_win.connect_unmap(move |_| {
                plasma_wayland::release_window_surface(&label_for_unmap);
            });

            let label_for_destroy = label.clone();
            gtk_win.connect_destroy(move |_| {
                plasma_wayland::release_window_surface(&label_for_destroy);
                if let Some(set_mutex) = HOOKED_WINDOWS.get() {
                    if let Ok(mut set) = set_mutex.lock() {
                        set.remove(&label_for_destroy);
                    }
                }
            });
        }

        // If the window is already mapped (e.g., `show()` completed before this closure ran),
        // bind immediately; duplicate bindings for the same `wl_surface` pointer are ignored.
        if gtk_win.is_mapped() {
            plasma_wayland::apply_to_window(&win_for_main, role);
        }
    });
}

/// Installs native GTK3 pointer crossing listeners on the sidebar window (so fast pointer exits
/// off the Wayland surface are never missed by WebKitGTK) and screen resolution/monitor change
/// listeners on `gdk::Screen` so the sidebar automatically recalculates its edge position.
#[cfg(target_os = "linux")]
pub fn install_sidebar_native_hooks<F>(window: &WebviewWindow, on_screen_change: F)
where
    F: Fn() + Send + Sync + 'static,
{
    #[allow(unused_imports)]
    use gdk::prelude::*;
    use gtk::prelude::{GtkWindowExt, WidgetExt, WidgetExtManual};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tauri::Emitter;

    static SIDEBAR_HOOKS_INSTALLED: AtomicBool = AtomicBool::new(false);
    static SCREEN_HOOKS_INSTALLED: AtomicBool = AtomicBool::new(false);

    let win_for_main = window.clone();
    let on_screen_change = Arc::new(on_screen_change);

    let _ = window.run_on_main_thread(move || {
        if let Ok(gtk_win) = win_for_main.gtk_window() {
            if !SIDEBAR_HOOKS_INSTALLED.swap(true, Ordering::SeqCst) {
                gtk_win.add_events(
                    gdk::EventMask::ENTER_NOTIFY_MASK | gdk::EventMask::LEAVE_NOTIFY_MASK,
                );

                let win_enter = win_for_main.clone();
                gtk_win.connect_enter_notify_event(move |w, ev| {
                    let (x, y) = ev.position();
                    let (native_w, native_h) = w.size();
                    let detail = ev.detail();
                    let mode = ev.mode();

                    // Symmetric filtering with leave-notify: only top-level boundary crossings
                    // (non-Inferior) for Normal or Ungrab transitions update hover state.
                    if detail != gdk::NotifyType::Inferior
                        && matches!(mode, gdk::CrossingMode::Normal | gdk::CrossingMode::Ungrab)
                    {
                        eprintln!(
                            "[sidebar-hover] Native GTK enter-notify ACCEPTED | coords=({:.1},{:.1}) native={}x{} mode={:?} detail={:?}",
                            x, y, native_w, native_h, mode, detail
                        );
                        let _ = win_enter.emit(
                            "sidebar-native-pointer",
                            serde_json::json!({
                                "kind": "enter",
                                "x": x.round(),
                                "y": y.round(),
                                "mode": format!("{:?}", mode),
                                "detail": format!("{:?}", detail),
                                "nativeWidth": native_w,
                                "nativeHeight": native_h
                            }),
                        );
                    } else {
                        eprintln!(
                            "[sidebar-hover] Native GTK enter-notify IGNORED | coords=({:.1},{:.1}) native={}x{} mode={:?} detail={:?}",
                            x, y, native_w, native_h, mode, detail
                        );
                    }
                    gtk::glib::Propagation::Proceed
                });

                let win_leave = win_for_main.clone();
                gtk_win.connect_leave_notify_event(move |w, ev| {
                    let (x, y) = ev.position();
                    let (native_w, native_h) = w.size();
                    let detail = ev.detail();
                    let mode = ev.mode();

                    // Ignore Inferior transitions (moving into the WebView child widget) and
                    // Grab crossings so moving between rail and panel never flickers.
                    if detail != gdk::NotifyType::Inferior
                        && matches!(mode, gdk::CrossingMode::Normal | gdk::CrossingMode::Ungrab)
                    {
                        eprintln!(
                            "[sidebar-hover] Native GTK leave-notify ACCEPTED | coords=({:.1},{:.1}) native={}x{} mode={:?} detail={:?}",
                            x, y, native_w, native_h, mode, detail
                        );
                        let _ = win_leave.emit(
                            "sidebar-native-pointer",
                            serde_json::json!({
                                "kind": "leave",
                                "x": x.round(),
                                "y": y.round(),
                                "mode": format!("{:?}", mode),
                                "detail": format!("{:?}", detail),
                                "nativeWidth": native_w,
                                "nativeHeight": native_h
                            }),
                        );
                    } else {
                        eprintln!(
                            "[sidebar-hover] Native GTK leave-notify IGNORED | coords=({:.1},{:.1}) native={}x{} mode={:?} detail={:?}",
                            x, y, native_w, native_h, mode, detail
                        );
                    }
                    gtk::glib::Propagation::Proceed
                });

                gtk_win.connect_destroy(|_| {
                    SIDEBAR_HOOKS_INSTALLED.store(false, Ordering::SeqCst);
                });
            }
        }

        if !SCREEN_HOOKS_INSTALLED.swap(true, Ordering::SeqCst) {
            if let Some(screen) = gdk::Screen::default() {
                let cb_monitors = Arc::clone(&on_screen_change);
                screen.connect_monitors_changed(move |_| {
                    eprintln!(
                        "[sidebar-pos] GDK screen 'monitors-changed' signal received; recalculating sidebar bounds..."
                    );
                    cb_monitors();
                });

                let cb_size = Arc::clone(&on_screen_change);
                screen.connect_size_changed(move |_| {
                    eprintln!(
                        "[sidebar-pos] GDK screen 'size-changed' signal received; recalculating sidebar bounds..."
                    );
                    cb_size();
                });
            }
        }
    });
}

#[cfg(not(target_os = "linux"))]
pub fn install_sidebar_native_hooks<F>(_window: &WebviewWindow, _on_screen_change: F)
where
    F: Fn() + Send + Sync + 'static,
{
}

/// Positions the native sidebar window at exact logical desktop coordinates `(x, y)`:
/// - **Wayland**: Uses KDE Plasma's `org_kde_plasma_surface.set_position(x, y)`. Never calls
///   X11-only positioning APIs and never silently reports success if unsupported.
/// - **X11**: Uses `window.set_position(LogicalPosition)` and reports the real result.
#[cfg(target_os = "linux")]
pub fn position_sidebar_window(window: &WebviewWindow, x: i32, y: i32) -> Result<String, String> {
    if is_wayland_window(window) {
        return plasma_wayland::set_window_position(window, PlasmaWindowRole::Sidebar, x, y);
    }

    match window.set_position(Position::Logical(LogicalPosition::new(x as f64, y as f64))) {
        Ok(()) => {
            let actual = window
                .outer_position()
                .ok()
                .map(|p| format!("({}, {}) physical", p.x, p.y))
                .unwrap_or_else(|| "unknown".to_string());
            let msg = format!(
                "X11 native set_position({}, {}) logical succeeded (reported outer_position: {})",
                x, y, actual
            );
            set_x11_position_status(msg.clone());
            Ok(msg)
        }
        Err(err) => {
            let msg = format!("X11 native set_position({}, {}) failed: {}", x, y, err);
            set_x11_position_status(msg.clone());
            Err(msg)
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn position_sidebar_window(window: &WebviewWindow, x: i32, y: i32) -> Result<String, String> {
    window
        .set_position(Position::Logical(LogicalPosition::new(x as f64, y as f64)))
        .map(|_| format!("Native set_position({}, {}) succeeded", x, y))
        .map_err(|e| format!("Native set_position({}, {}) failed: {}", x, y, e))
}

/// Authoritative native resize + edge-positioning pass for the sidebar window on Linux (GTK3 / Wayland & X11).
///
/// Root cause addressed:
/// - On GTK3 + KDE Plasma Wayland, a non-resizable `GtkApplicationWindow` holding a `WebKitWebView`
///   retains the previous expanded `size_request` / geometry bounds when collapsing (`280px -> 44px`),
///   causing `window.set_size()` alone to leave the native window partially expanded.
/// - Moving a right-edge window to `mon_w - collapsed_w` BEFORE shrinking also causes KWin to clamp
///   the wider window inward and never apply the collapsed edge coordinate after shrinking.
///
/// This helper executes on the GTK main thread, guarded by `latest_seq` so stale transitions never
/// override newer ones:
/// 1. Resets child widget minimum size requests (`1x1`) when shrinking so GTK3/WebKitGTK can shrink
///    all the way down to the configured `collapsed_width` (e.g. `14px..64px`).
/// 2. Updates Tauri min/max bounds in the safe order (lower min before max on shrink; raise max
///    before min on expand) and calls `gtk_win.set_size_request`, `set_default_size`, `resize`,
///    and `queue_resize`.
/// 3. Applies native screen-edge positioning (`org_kde_plasma_surface.set_position` on Wayland,
///    `set_position` on X11) AFTER resizing so KWin anchors the actual target width cleanly.
/// 4. Schedules a single `idle_add_local_once` verification pass after GTK finishes layout/commit
///    to log the actual native width after resizing and re-enforce size + position if GTK/KWin lagged.
#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
pub fn resize_and_position_sidebar_native(
    window: &WebviewWindow,
    target_w: f64,
    target_h: f64,
    target_x: i32,
    target_y: i32,
    expanded: bool,
    show_window: bool,
    configured_collapsed_w: i32,
    configured_expanded_w: i32,
    seq: u64,
    latest_seq: &'static std::sync::atomic::AtomicU64,
    reason: String,
) {
    use gtk::prelude::{ContainerExt, GtkWindowExt, WidgetExt};
    use std::sync::atomic::Ordering;
    use tauri::{Emitter, LogicalSize, Size};

    fn clear_child_size_requests(widget: &gtk::Widget) {
        use gtk::prelude::{Cast, ContainerExt, WidgetExt};
        widget.set_size_request(1, 1);
        if let Ok(container) = widget.clone().downcast::<gtk::Container>() {
            for child in container.children() {
                clear_child_size_requests(&child);
            }
        }
    }

    let target_w_i32 = target_w.round().max(14.0) as i32;
    let target_h_i32 = target_h.round().max(180.0) as i32;
    let state_label = if expanded { "expanded" } else { "collapsed" };

    // Always store desired Wayland coordinates in memory first so if `show()` maps a brand new
    // `wl_surface`, GTK's `connect_map` hook places it at the exact edge on its first frame.
    if is_wayland_window(window) {
        plasma_wayland::set_desired_position(window.label(), target_x, target_y);
    }

    let win_main = window.clone();
    let _ = window.run_on_main_thread(move || {
        if latest_seq.load(Ordering::SeqCst) != seq {
            eprintln!(
                "[sidebar-resize] seq={} skipped on main thread (superseded by seq={})",
                seq,
                latest_seq.load(Ordering::SeqCst)
            );
            return;
        }

        let gtk_win_opt = win_main.gtk_window().ok();
        let is_currently_mapped = gtk_win_opt
            .as_ref()
            .map(|g| g.is_realized() && g.is_mapped() && g.is_visible())
            .unwrap_or(false);

        // If this is a hover/resize pass (not an explicit show) and the window is currently hidden,
        // abort safely without touching GTK/Wayland handles or popping the hidden window back up.
        if !show_window && !is_currently_mapped {
            eprintln!(
                "[sidebar-resize] seq={} skipped ({}): sidebar window is hidden/unmapped",
                seq, reason
            );
            return;
        }

        let scale = win_main.scale_factor().unwrap_or(1.0).max(0.5);
        let tauri_before = win_main
            .inner_size()
            .ok()
            .map(|s| ((s.width as f64 / scale).round() as i32, (s.height as f64 / scale).round() as i32));
        let gtk_before = gtk_win_opt.as_ref().map(|g| g.size());
        let actual_before_w = gtk_before
            .map(|(w, _)| w)
            .or_else(|| tauri_before.map(|(w, _)| w))
            .unwrap_or(0);
        let shrinking = target_w_i32 < actual_before_w;

        eprintln!(
            "[sidebar-resize] seq={} START ({}) | state={} show={} mapped={} | cfgCollapsed={}px cfgExpanded={}px | before: gtk={:?} tauriLogical={:?} | target={}x{} @ ({},{}) | shrinking={}",
            seq,
            reason,
            state_label,
            show_window,
            is_currently_mapped,
            configured_collapsed_w,
            configured_expanded_w,
            gtk_before,
            tauri_before,
            target_w_i32,
            target_h_i32,
            target_x,
            target_y,
            shrinking,
        );

        let logical_target = Size::Logical(LogicalSize::new(target_w_i32 as f64, target_h_i32 as f64));

        // 1. Recursively clear child widget minimum size requests (GtkBox + WebKitWebView)
        //    so GTK3/WebKitGTK never clamps the top-level window above `target_w_i32`.
        if let Some(ref gtk_win) = gtk_win_opt {
            for child in gtk_win.children() {
                clear_child_size_requests(&child);
            }
        }

        // 2. Apply Tauri min/max bounds in safe order so min_size never transiently exceeds max_size.
        if shrinking {
            if let Err(err) = win_main.set_min_size(Some(logical_target)) {
                eprintln!("[sidebar-resize] seq={} set_min_size error: {}", seq, err);
            }
            if let Err(err) = win_main.set_max_size(Some(logical_target)) {
                eprintln!("[sidebar-resize] seq={} set_max_size error: {}", seq, err);
            }
        } else {
            if let Err(err) = win_main.set_max_size(Some(logical_target)) {
                eprintln!("[sidebar-resize] seq={} set_max_size error: {}", seq, err);
            }
            if let Err(err) = win_main.set_min_size(Some(logical_target)) {
                eprintln!("[sidebar-resize] seq={} set_min_size error: {}", seq, err);
            }
        }
        if let Err(err) = win_main.set_size(logical_target) {
            eprintln!("[sidebar-resize] seq={} set_size error: {}", seq, err);
        }

        // 3. Enforce exact GTK3 top-level size directly on the GTK main thread so GTK immediately
        //    commits the new Wayland xdg_toplevel surface size.
        if let Some(ref gtk_win) = gtk_win_opt {
            gtk_win.set_size_request(target_w_i32, target_h_i32);
            gtk_win.set_default_size(target_w_i32, target_h_i32);
            gtk_win.resize(target_w_i32, target_h_i32);
            gtk_win.queue_resize();
        }

        // 4. Show window if requested and not yet visible. On Wayland, `connect_map` will safely
        //    bind `org_kde_plasma_surface` + apply `(target_x, target_y)` as soon as `wl_surface` exists.
        if show_window && !is_currently_mapped {
            if let Err(err) = win_main.show() {
                eprintln!("[sidebar-resize] seq={} win.show() error: {}", seq, err);
            }
            reinforce_skip_switcher_post_show(&win_main, PlasmaWindowRole::Sidebar);
        }

        // 5. If the window is ALREADY mapped and visible, apply native position right now.
        //    If it was just shown, skip calling `window_handle()` synchronously before map;
        //    `connect_map` + the idle pass below will position it once mapped.
        if is_currently_mapped || !is_wayland_window(&win_main) {
            let pos_res = position_sidebar_window(&win_main, target_x, target_y);
            match &pos_res {
                Ok(detail) => eprintln!("[sidebar-resize] seq={} pos pass-1 OK: {}", seq, detail),
                Err(err) => eprintln!("[sidebar-resize] seq={} pos pass-1 ERR: {}", seq, err),
            }
        }

        // 6. Post-layout idle verification & re-enforcement pass (runs once GTK commits the frame).
        let win_idle = win_main.clone();
        let reason_idle = reason.clone();
        gtk::glib::idle_add_local_once(move || {
            if latest_seq.load(Ordering::SeqCst) != seq {
                return;
            }

            let Ok(gtk_win) = win_idle.gtk_window() else {
                return;
            };
            if !gtk_win.is_realized() || !gtk_win.is_mapped() || !gtk_win.is_visible() {
                eprintln!(
                    "[sidebar-resize] seq={} idle skipped: window no longer mapped/visible",
                    seq
                );
                return;
            }

            let (cur_w, cur_h) = gtk_win.size();
            if (cur_w - target_w_i32).abs() > 1 || (cur_h - target_h_i32).abs() > 1 {
                eprintln!(
                    "[sidebar-resize] seq={} idle corrective resize: gtk currently {}x{}, forcing {}x{}",
                    seq, cur_w, cur_h, target_w_i32, target_h_i32
                );
                for child in gtk_win.children() {
                    clear_child_size_requests(&child);
                }
                if target_w_i32 < cur_w {
                    let _ = win_idle.set_min_size(Some(logical_target));
                    let _ = win_idle.set_max_size(Some(logical_target));
                } else {
                    let _ = win_idle.set_max_size(Some(logical_target));
                    let _ = win_idle.set_min_size(Some(logical_target));
                }
                let _ = win_idle.set_size(logical_target);
                gtk_win.set_size_request(target_w_i32, target_h_i32);
                gtk_win.set_default_size(target_w_i32, target_h_i32);
                gtk_win.resize(target_w_i32, target_h_i32);
                gtk_win.queue_resize();
            }
            let gtk_after = Some(gtk_win.size());
            let gtk_alloc = gtk_win.allocation();

            // Re-send native Wayland/X11 edge position once the resized buffer is allocated so
            // KWin always locks the collapsed/expanded surface flush to the configured edge.
            let pos_idle = position_sidebar_window(&win_idle, target_x, target_y);

            let scale_after = win_idle.scale_factor().unwrap_or(1.0).max(0.5);
            let tauri_after = win_idle.inner_size().ok().map(|s| {
                (
                    (s.width as f64 / scale_after).round() as i32,
                    (s.height as f64 / scale_after).round() as i32,
                )
            });
            let actual_after_w = gtk_after
                .map(|(w, _)| w)
                .or_else(|| tauri_after.map(|(w, _)| w))
                .unwrap_or(target_w_i32);

            crate::windows::record_sidebar_native_width(actual_after_w);

            eprintln!(
                "[sidebar-resize] seq={} COMPLETE ({}) | state={} | before={}px target={}px after={}px (gtk={:?}, gtkAlloc={}x{}, tauriLogical={:?}, matched={}) | pos=({},{}) result={:?}",
                seq,
                reason_idle,
                state_label,
                actual_before_w,
                target_w_i32,
                actual_after_w,
                gtk_after,
                gtk_alloc.width(),
                gtk_alloc.height(),
                tauri_after,
                (actual_after_w - target_w_i32).abs() <= 1,
                target_x,
                target_y,
                pos_idle,
            );

            let _ = win_idle.emit(
                "sidebar-geometry-synced",
                serde_json::json!({
                    "visibility": state_label,
                    "expanded": expanded,
                    "actualWidth": actual_after_w,
                    "allocWidth": gtk_alloc.width(),
                    "targetWidth": target_w_i32,
                    "targetHeight": target_h_i32,
                    "targetX": target_x,
                    "targetY": target_y,
                    "seq": seq
                }),
            );
        });
    });
}

/// Safely hides the sidebar window on the GTK main thread, guarded by `latest_seq` so an
/// older hide can never override a newer show click.
#[cfg(target_os = "linux")]
pub fn hide_sidebar_native(
    window: &WebviewWindow,
    seq: u64,
    latest_seq: &'static std::sync::atomic::AtomicU64,
    reason: String,
) {
    use std::sync::atomic::Ordering;

    let win_main = window.clone();
    let _ = window.run_on_main_thread(move || {
        if latest_seq.load(Ordering::SeqCst) != seq {
            eprintln!(
                "[sidebar-lifecycle] seq={} hide skipped (superseded by seq={})",
                seq,
                latest_seq.load(Ordering::SeqCst)
            );
            return;
        }
        eprintln!("[sidebar-lifecycle] seq={} hiding native sidebar window ({})", seq, reason);
        if let Err(err) = win_main.hide() {
            eprintln!("[sidebar-lifecycle] seq={} win.hide() error: {}", seq, err);
        }
    });
}

#[cfg(not(target_os = "linux"))]
#[allow(clippy::too_many_arguments)]
pub fn resize_and_position_sidebar_native(
    window: &WebviewWindow,
    target_w: f64,
    target_h: f64,
    target_x: i32,
    target_y: i32,
    _expanded: bool,
    show_window: bool,
    _configured_collapsed_w: i32,
    _configured_expanded_w: i32,
    _seq: u64,
    _latest_seq: &'static std::sync::atomic::AtomicU64,
    _reason: String,
) {
    use tauri::{LogicalSize, Size};
    let size = Size::Logical(LogicalSize::new(target_w, target_h));
    let _ = window.set_min_size(Some(size));
    let _ = window.set_max_size(Some(size));
    let _ = window.set_size(size);
    if show_window {
        let _ = window.show();
    }
    crate::windows::record_sidebar_native_width(target_w.round() as i32);
    let _ = position_sidebar_window(window, target_x, target_y);
}

#[cfg(not(target_os = "linux"))]
pub fn hide_sidebar_native(
    window: &WebviewWindow,
    _seq: u64,
    _latest_seq: &'static std::sync::atomic::AtomicU64,
    _reason: String,
) {
    let _ = window.hide();
}

/// Configures native Linux window behavior for an individual Sticky Note (`sticky-*`):
/// - **Wayland (KDE Plasma 6.8+)**: Installs GTK3 Wayland lifecycle hooks to associate the real
///   `wl_surface` with `org_kde_plasma_shell` and send `set_skip_taskbar(1)` + `set_skip_switcher(1)`.
///   Does NOT call X11-only APIs.
/// - **X11**: Applies EWMH `_NET_WM_WINDOW_TYPE_UTILITY` + `SKIP_TASKBAR` + `SKIP_PAGER` before map.
#[cfg(target_os = "linux")]
pub fn configure_sticky_note_window(window: &WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

    if window.label() == "main" {
        return;
    }

    if is_wayland_window(window) {
        register_wayland_lifecycle_hooks(window, PlasmaWindowRole::StickyNote);
        return;
    }

    // X11-only EWMH pre-map configuration
    if let Ok(gtk_win) = window.gtk_window() {
        gtk_win.set_decorated(false);
        gtk_win.set_type_hint(gdk::WindowTypeHint::Utility);
        gtk_win.set_skip_taskbar_hint(true);
        gtk_win.set_skip_pager_hint(true);
        gtk_win.set_role("smart-sticky-note");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn configure_sticky_note_window(_window: &WebviewWindow) {}

/// Configures native Linux window behavior for the Desktop Edge Sidebar (`sidebar`):
/// - **Wayland (KDE Plasma 6.8+)**: Installs GTK3 Wayland lifecycle hooks to associate the real
///   `wl_surface` with `org_kde_plasma_shell` and send `set_skip_taskbar(1)` + `set_skip_switcher(1)`.
///   Does NOT call X11-only APIs.
/// - **X11**: Applies EWMH `_NET_WM_WINDOW_TYPE_DOCK` + `SKIP_TASKBAR` + `SKIP_PAGER` + `stick()`.
#[cfg(target_os = "linux")]
pub fn configure_sidebar_window(window: &WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

    if window.label() == "main" {
        return;
    }

    if is_wayland_window(window) {
        register_wayland_lifecycle_hooks(window, PlasmaWindowRole::Sidebar);
        return;
    }

    // X11-only EWMH pre-map configuration
    if let Ok(gtk_win) = window.gtk_window() {
        gtk_win.set_decorated(false);
        gtk_win.set_type_hint(gdk::WindowTypeHint::Dock);
        gtk_win.set_skip_taskbar_hint(true);
        gtk_win.set_skip_pager_hint(true);
        gtk_win.stick();
        gtk_win.set_role("smart-sticky-sidebar");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn configure_sidebar_window(_window: &WebviewWindow) {}

/// Post-show synchronization hook invoked after `window.show()` for sticky notes and the sidebar:
/// - **Wayland**: Ensures `org_kde_plasma_shell` `set_skip_taskbar(1)` + `set_skip_switcher(1)`
///   are applied on the GTK main thread once the `wl_surface` exists (idempotent per `wl_surface`).
/// - **X11**: Re-asserts `_NET_WM_STATE_SKIP_TASKBAR` and `_NET_WM_STATE_SKIP_PAGER`.
#[cfg(target_os = "linux")]
pub fn reinforce_skip_switcher_post_show(window: &WebviewWindow, role: PlasmaWindowRole) {
    use gtk::prelude::{GtkWindowExt, WidgetExt};

    if window.label() == "main" {
        return;
    }

    if is_wayland_window(window) {
        let win_for_main = window.clone();
        let _ = window.run_on_main_thread(move || {
            let win_idle = win_for_main.clone();
            gtk::glib::idle_add_local_once(move || {
                // Only invoke `apply_to_window` if the window is still mapped & visible;
                // prevents `tao` `NonNull::new_unchecked` panics if the window was rapidly hidden.
                if let Ok(gtk_win) = win_idle.gtk_window() {
                    if gtk_win.is_realized() && gtk_win.is_mapped() && gtk_win.is_visible() {
                        plasma_wayland::apply_to_window(&win_idle, role);
                    }
                }
            });
        });
        return;
    }

    // X11-only post-map reinforcement
    if let Ok(gtk_win) = window.gtk_window() {
        gtk_win.set_skip_taskbar_hint(true);
        gtk_win.set_skip_pager_hint(true);
    }
}

#[cfg(not(target_os = "linux"))]
pub fn reinforce_skip_switcher_post_show(_window: &WebviewWindow, _role: PlasmaWindowRole) {}

/// Releases any active native Wayland `org_kde_plasma_surface` bound to a window label
/// before permanent destruction.
pub fn cleanup_window_surface(window_label: &str) {
    plasma_wayland::release_window_surface(window_label);
}

/// Returns an accurate runtime diagnostic description of taskbar & ALT+TAB exclusion behavior
/// on the active Linux display server.
pub fn describe_alt_tab_behavior() -> String {
    if !is_wayland_session() {
        "Active (X11 EWMH: UTILITY/DOCK + SKIP_TASKBAR + SKIP_PAGER)".to_string()
    } else {
        plasma_wayland::status_summary()
    }
}

/// Returns an honest runtime diagnostic description of native sidebar positioning status.
pub fn describe_sidebar_position_status() -> String {
    if is_wayland_session() {
        plasma_wayland::last_position_status()
    } else {
        LAST_X11_POSITION_STATUS
            .get()
            .and_then(|m| m.lock().ok().map(|g| g.clone()))
            .unwrap_or_else(|| "X11: native set_position active.".to_string())
    }
}

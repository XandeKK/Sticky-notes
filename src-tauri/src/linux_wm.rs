use std::env;
use tauri::WebviewWindow;

/// Detects whether the current Linux graphical session is running under Wayland.
pub fn is_wayland_session() -> bool {
    // Allow explicit GDK_BACKEND=x11 override (XWayland) to be detected accurately.
    if let Ok(backend) = env::var("GDK_BACKEND") {
        if backend.eq_ignore_ascii_case("x11") {
            return false;
        }
    }
    env::var("XDG_SESSION_TYPE")
        .map(|v| v.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
        || env::var("WAYLAND_DISPLAY").is_ok()
}

/// Applies native Linux GTK3 / X11 EWMH window hints so an individual Sticky Note:
/// - Is excluded from ALT+TAB switchers (`_NET_WM_WINDOW_TYPE_UTILITY` + `SKIP_TASKBAR` + `SKIP_PAGER`)
/// - Remains freely movable, resizable, and able to receive keyboard input for editing notes/tasks
/// - Keeps `always_on_top` completely independent of ALT+TAB exclusion
///
/// MUST be invoked while the window is still hidden (`visible(false)`) prior to its first `show()`,
/// because X11 window managers (Mutter, KWin, Xfwm4) read `_NET_WM_WINDOW_TYPE` at map time.
#[cfg(target_os = "linux")]
pub fn configure_sticky_note_window(window: &WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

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

/// Applies native Linux GTK3 / X11 EWMH hints for the Desktop Edge Sidebar:
/// - `_NET_WM_WINDOW_TYPE_DOCK` excludes it from ALT+TAB, taskbar, and overview/expose
/// - `SKIP_TASKBAR` and `SKIP_PAGER` reinforce exclusion across GNOME, KDE Plasma, XFCE, Cinnamon
/// - `stick()` keeps the sidebar present across all virtual desktops/workspaces
#[cfg(target_os = "linux")]
pub fn configure_sidebar_window(window: &WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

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

/// Re-asserts skip-taskbar and skip-pager state after mapping for compositors that inspect
/// EWMH `_NET_WM_STATE` properties after `show()`.
#[cfg(target_os = "linux")]
pub fn reinforce_skip_switcher_post_show(window: &WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

    if let Ok(gtk_win) = window.gtk_window() {
        gtk_win.set_skip_taskbar_hint(true);
        gtk_win.set_skip_pager_hint(true);
    }
}

#[cfg(not(target_os = "linux"))]
pub fn reinforce_skip_switcher_post_show(_window: &WebviewWindow) {}

/// Returns a transparent, honest description of ALT+TAB exclusion behavior on the active
/// Linux display server without overpromising unsupported Wayland compositor features.
pub fn describe_alt_tab_behavior() -> String {
    if !is_wayland_session() {
        "Active (X11 EWMH: UTILITY/DOCK + SKIP_TASKBAR + SKIP_PAGER)".to_string()
    } else {
        "Wayland session: GTK skip-taskbar/pager & utility/dock hints applied. GNOME/KDE Wayland compositors may restrict client-side ALT+TAB hiding and edge positioning; launch with GDK_BACKEND=x11 (XWayland) or add a KDE KWin Window Rule for strict exclusion.".to_string()
    }
}

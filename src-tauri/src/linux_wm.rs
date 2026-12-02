use crate::plasma_wayland::{self, PlasmaWindowRole};
use std::env;
use tauri::WebviewWindow;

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
            "[plasma-wayland] Detected Linux Wayland session (desktop='{}', WAYLAND_DISPLAY='{}'). Sticky notes and sidebar will use native org_kde_plasma_shell (set_skip_taskbar + set_skip_switcher); main window retains normal taskbar & ALT+TAB behavior.",
            desktop,
            env::var("WAYLAND_DISPLAY").unwrap_or_else(|_| "unset".to_string())
        );
    } else {
        eprintln!(
            "[linux-wm] Detected Linux X11 session (desktop='{}', DISPLAY='{}'). Sticky notes and sidebar will use X11 EWMH UTILITY/DOCK + SKIP_TASKBAR + SKIP_PAGER hints; main window retains normal taskbar & ALT+TAB behavior.",
            desktop,
            env::var("DISPLAY").unwrap_or_else(|_| "unset".to_string())
        );
    }
}

/// Checks via `raw-window-handle` whether a specific window is backed by Wayland (never guessing
/// when the actual runtime GDK display handle is available).
#[cfg(target_os = "linux")]
fn is_wayland_window(window: &WebviewWindow) -> bool {
    use raw_window_handle::{HasDisplayHandle, RawDisplayHandle};

    match window.display_handle() {
        Ok(handle) => matches!(handle.as_raw(), RawDisplayHandle::Wayland(_)),
        Err(_) => is_wayland_session(),
    }
}

/// Tracks which window labels already have GTK3 Wayland `map`/`unmap`/`destroy` lifecycle hooks
/// installed so re-showing or focusing an existing window never registers duplicate handlers.
#[cfg(target_os = "linux")]
fn register_wayland_lifecycle_hooks(window: &WebviewWindow, role: PlasmaWindowRole) {
    use gtk::prelude::{GtkWindowExt, WidgetExt};
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};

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
    use gtk::prelude::GtkWindowExt;

    if window.label() == "main" {
        return;
    }

    if is_wayland_window(window) {
        let win_for_main = window.clone();
        let _ = window.run_on_main_thread(move || {
            let win_idle = win_for_main.clone();
            gtk::glib::idle_add_local_once(move || {
                plasma_wayland::apply_to_window(&win_idle, role);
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

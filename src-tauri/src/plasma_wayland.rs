//! Native KDE Plasma Wayland integration via the `org_kde_plasma_shell` protocol.
//!
//! Associates each floating sticky note (`sticky-*`) and desktop sidebar (`sidebar`)
//! window's real Wayland `wl_surface` with an `org_kde_plasma_surface` object and sends:
//! - `set_skip_taskbar(1)` (protocol version >= 2)
//! - `set_skip_switcher(1)` (protocol version >= 5)
//!
//! The main manager window (`main`) is never passed into this module so it preserves
//! standard KDE Plasma taskbar and ALT+TAB switcher behavior.

/// Identifies which non-main desktop widget window is being configured on KDE Plasma Wayland.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlasmaWindowRole {
    StickyNote,
    Sidebar,
}

impl PlasmaWindowRole {
    pub fn as_str(self) -> &'static str {
        match self {
            PlasmaWindowRole::StickyNote => "sticky-note",
            PlasmaWindowRole::Sidebar => "sidebar",
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::PlasmaWindowRole;
    use raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::{Mutex, OnceLock};
    use tauri::WebviewWindow;
    use wayland_client::backend::{Backend, ObjectId};
    use wayland_client::protocol::wl_registry::{self, WlRegistry};
    use wayland_client::protocol::wl_surface::WlSurface;
    use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle};
    use wayland_protocols_plasma::plasma_shell::client::org_kde_plasma_shell::OrgKdePlasmaShell;
    use wayland_protocols_plasma::plasma_shell::client::org_kde_plasma_surface::OrgKdePlasmaSurface;

    const MIN_VERSION_SKIP_TASKBAR: u32 = 2;
    const MIN_VERSION_SKIP_SWITCHER: u32 = 5;

    /// Tracks the negotiated state of `org_kde_plasma_shell` on the active Wayland compositor.
    #[derive(Debug, Default)]
    struct PlasmaDispatchState {
        plasma_shell: Option<OrgKdePlasmaShell>,
        advertised_version: Option<u32>,
        negotiated_version: Option<u32>,
    }

    impl Dispatch<WlRegistry, ()> for PlasmaDispatchState {
        fn event(
            state: &mut Self,
            registry: &WlRegistry,
            event: wl_registry::Event,
            _data: &(),
            _conn: &Connection,
            qh: &QueueHandle<Self>,
        ) {
            if let wl_registry::Event::Global {
                name,
                interface,
                version,
            } = event
            {
                if interface == OrgKdePlasmaShell::interface().name {
                    let max_supported = OrgKdePlasmaShell::interface().version;
                    let negotiated = version.min(max_supported);
                    let shell =
                        registry.bind::<OrgKdePlasmaShell, _, _>(name, negotiated, qh, ());
                    state.advertised_version = Some(version);
                    state.negotiated_version = Some(negotiated);
                    state.plasma_shell = Some(shell);
                }
            }
        }
    }

    impl Dispatch<OrgKdePlasmaShell, ()> for PlasmaDispatchState {
        fn event(
            _state: &mut Self,
            _proxy: &OrgKdePlasmaShell,
            _event: <OrgKdePlasmaShell as Proxy>::Event,
            _data: &(),
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
            // `org_kde_plasma_shell` currently defines no client events.
        }
    }

    impl Dispatch<OrgKdePlasmaSurface, ()> for PlasmaDispatchState {
        fn event(
            _state: &mut Self,
            _proxy: &OrgKdePlasmaSurface,
            _event: <OrgKdePlasmaSurface as Proxy>::Event,
            _data: &(),
            _conn: &Connection,
            _qh: &QueueHandle<Self>,
        ) {
            // `auto_hidden_panel_hidden` / `auto_hidden_panel_shown` do not apply to
            // sticky notes or the interactive sidebar.
        }
    }

    /// Holds an active `org_kde_plasma_surface` bound to a specific native `wl_surface` pointer.
    /// Kept alive until the GTK window unmaps or destroys so KWin retains skip_taskbar/skip_switcher.
    struct BoundPlasmaSurface {
        surface_addr: usize,
        plasma_surface: OrgKdePlasmaSurface,
    }

    struct ActivePlasmaContext {
        conn: Connection,
        event_queue: EventQueue<PlasmaDispatchState>,
        state: PlasmaDispatchState,
        active_surfaces: HashMap<String, BoundPlasmaSurface>,
    }

    enum PlasmaManagerState {
        Uninitialized,
        Ready(ActivePlasmaContext),
        Unavailable(String),
    }

    static PLASMA_MANAGER: OnceLock<Mutex<PlasmaManagerState>> = OnceLock::new();

    fn manager() -> &'static Mutex<PlasmaManagerState> {
        PLASMA_MANAGER.get_or_init(|| Mutex::new(PlasmaManagerState::Uninitialized))
    }

    /// Extracts the native Wayland `wl_display` and `wl_surface` pointers from a Tauri window
    /// using `raw-window-handle`. Never confuses Tauri window labels with Wayland surfaces.
    fn extract_wayland_handles(
        window: &WebviewWindow,
        role: PlasmaWindowRole,
    ) -> Option<(*mut c_void, *mut c_void)> {
        let label = window.label();

        let display_handle = match window.display_handle() {
            Ok(h) => h,
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] Failed to obtain display handle for window '{}' ({}): {}",
                    label,
                    role.as_str(),
                    err
                );
                return None;
            }
        };

        let display_ptr = match display_handle.as_raw() {
            RawDisplayHandle::Wayland(wl_disp) => wl_disp.display.as_ptr(),
            other => {
                eprintln!(
                    "[plasma-wayland] Skipping window '{}' ({}): display handle is not Wayland ({:?}).",
                    label,
                    role.as_str(),
                    other
                );
                return None;
            }
        };

        let window_handle = match window.window_handle() {
            Ok(h) => h,
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] Window '{}' ({}) has no Wayland wl_surface yet ({}); deferring until GTK map completes.",
                    label,
                    role.as_str(),
                    err
                );
                return None;
            }
        };

        let surface_ptr = match window_handle.as_raw() {
            RawWindowHandle::Wayland(wl_win) => wl_win.surface.as_ptr(),
            other => {
                eprintln!(
                    "[plasma-wayland] Skipping window '{}' ({}): window handle is not Wayland ({:?}).",
                    label,
                    role.as_str(),
                    other
                );
                return None;
            }
        };

        if display_ptr.is_null() || surface_ptr.is_null() {
            eprintln!(
                "[plasma-wayland] Window '{}' ({}) returned null Wayland pointer (display={:p}, surface={:p}); deferring.",
                label,
                role.as_str(),
                display_ptr,
                surface_ptr
            );
            return None;
        }

        Some((display_ptr, surface_ptr))
    }

    /// Initializes the singleton guest `wayland-client` connection on GTK's `wl_display`
    /// using an isolated private `EventQueue` so GTK's default Wayland queue is never disturbed.
    fn ensure_initialized(guard: &mut PlasmaManagerState, display_ptr: *mut c_void) {
        if !matches!(guard, PlasmaManagerState::Uninitialized) {
            return;
        }

        eprintln!(
            "[plasma-wayland] Wayland session detected (wl_display={:p}); probing org_kde_plasma_shell protocol...",
            display_ptr
        );

        // SAFETY: `display_ptr` comes from GTK/GDK's active `RawDisplayHandle::Wayland`
        // for the lifetime of the GUI process. `from_foreign_display` attaches in guest mode
        // and will never disconnect GTK's `wl_display` on drop.
        let backend = unsafe { Backend::from_foreign_display(display_ptr.cast()) };
        let conn = Connection::from_backend(backend);
        let mut event_queue: EventQueue<PlasmaDispatchState> = conn.new_event_queue();
        let qh = event_queue.handle();
        let mut state = PlasmaDispatchState::default();

        // Bind global registry on our private event queue and synchronize once to discover globals.
        let _registry = conn.display().get_registry(&qh, ());
        if let Err(err) = event_queue.roundtrip(&mut state) {
            let reason = format!(
                "Wayland registry roundtrip failed during org_kde_plasma_shell discovery: {}",
                err
            );
            eprintln!("[plasma-wayland] ERROR: {}", reason);
            *guard = PlasmaManagerState::Unavailable(reason);
            return;
        }

        match (
            &state.plasma_shell,
            state.advertised_version,
            state.negotiated_version,
        ) {
            (Some(_), Some(advertised), Some(negotiated)) => {
                eprintln!(
                    "[plasma-wayland] org_kde_plasma_shell protocol available: compositor advertised v{}, negotiated v{} (skip_taskbar >= v{}: {}, skip_switcher >= v{}: {}).",
                    advertised,
                    negotiated,
                    MIN_VERSION_SKIP_TASKBAR,
                    negotiated >= MIN_VERSION_SKIP_TASKBAR,
                    MIN_VERSION_SKIP_SWITCHER,
                    negotiated >= MIN_VERSION_SKIP_SWITCHER
                );
                *guard = PlasmaManagerState::Ready(ActivePlasmaContext {
                    conn,
                    event_queue,
                    state,
                    active_surfaces: HashMap::new(),
                });
            }
            _ => {
                let reason = "org_kde_plasma_shell protocol is not advertised by this Wayland compositor".to_string();
                eprintln!("[plasma-wayland] {}", reason);
                *guard = PlasmaManagerState::Unavailable(reason);
            }
        }
    }

    /// Associates a mapped Tauri sticky-note or sidebar window's native Wayland `wl_surface`
    /// with `org_kde_plasma_surface` and sends `set_skip_taskbar(1)` + `set_skip_switcher(1)`.
    pub fn apply_to_window(window: &WebviewWindow, role: PlasmaWindowRole) {
        let label = window.label().to_string();

        // Hard safety guard: never strip taskbar or ALT+TAB from the main Manager window.
        if label == "main" {
            return;
        }

        let Some((display_ptr, surface_ptr)) = extract_wayland_handles(window, role) else {
            return;
        };
        let surface_addr = surface_ptr as usize;

        let Ok(mut guard) = manager().lock() else {
            eprintln!(
                "[plasma-wayland] ERROR: Failed to lock Plasma Wayland state mutex for '{}'.",
                label
            );
            return;
        };

        ensure_initialized(&mut guard, display_ptr);

        let PlasmaManagerState::Ready(ctx) = &mut *guard else {
            return;
        };

        // Prevent duplicate `org_kde_plasma_shell.get_surface` on the exact same `wl_surface`
        // (KWin raises a Wayland protocol error if two plasma surfaces are created for one wl_surface).
        let existing_addr = ctx.active_surfaces.get(&label).map(|b| b.surface_addr);
        if let Some(prev_addr) = existing_addr {
            if prev_addr == surface_addr {
                return;
            }
            eprintln!(
                "[plasma-wayland] Window '{}' ({}) received a new wl_surface={:p} (previous 0x{:x}); destroying stale org_kde_plasma_surface before re-binding.",
                label,
                role.as_str(),
                surface_ptr,
                prev_addr
            );
            if let Some(old) = ctx.active_surfaces.remove(&label) {
                old.plasma_surface.destroy();
                let _ = ctx.conn.flush();
            }
        }

        let Some(plasma_shell) = ctx.state.plasma_shell.clone() else {
            return;
        };
        let negotiated_version = ctx.state.negotiated_version.unwrap_or(0);

        // SAFETY: `surface_ptr` is a live `wl_surface*` owned by GTK3's mapped `GdkWindow`
        // on the same `wl_display` wrapped by `ctx.conn`. `ObjectId::from_ptr` wraps it as
        // an unmanaged foreign reference without touching GTK's proxy listener or user data.
        let surface_id = match unsafe { ObjectId::from_ptr(WlSurface::interface(), surface_ptr.cast()) }
        {
            Ok(id) => id,
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] ERROR: Failed to wrap wl_surface={:p} for window '{}' ({}): {}",
                    surface_ptr,
                    label,
                    role.as_str(),
                    err
                );
                return;
            }
        };

        let wl_surface = match WlSurface::from_id(&ctx.conn, surface_id) {
            Ok(s) => s,
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] ERROR: Failed to construct WlSurface proxy from ObjectId for window '{}' ({}): {}",
                    label,
                    role.as_str(),
                    err
                );
                return;
            }
        };

        let qh = ctx.event_queue.handle();
        let plasma_surface = plasma_shell.get_surface(&wl_surface, &qh, ());
        eprintln!(
            "[plasma-wayland] Associated window '{}' ({}) with native Wayland wl_surface={:p} via org_kde_plasma_shell v{}.",
            label,
            role.as_str(),
            surface_ptr,
            negotiated_version
        );

        if negotiated_version >= MIN_VERSION_SKIP_TASKBAR {
            plasma_surface.set_skip_taskbar(1);
            eprintln!(
                "[plasma-wayland] Sent org_kde_plasma_surface.set_skip_taskbar(1) for window '{}' ({}, wl_surface={:p}).",
                label,
                role.as_str(),
                surface_ptr
            );
        } else {
            eprintln!(
                "[plasma-wayland] WARNING: Negotiated org_kde_plasma_shell v{} < v{}; set_skip_taskbar(1) unsupported for window '{}'.",
                negotiated_version, MIN_VERSION_SKIP_TASKBAR, label
            );
        }

        if negotiated_version >= MIN_VERSION_SKIP_SWITCHER {
            plasma_surface.set_skip_switcher(1);
            eprintln!(
                "[plasma-wayland] Sent org_kde_plasma_surface.set_skip_switcher(1) for window '{}' ({}, wl_surface={:p}).",
                label,
                role.as_str(),
                surface_ptr
            );
        } else {
            eprintln!(
                "[plasma-wayland] WARNING: Negotiated org_kde_plasma_shell v{} < v{}; set_skip_switcher(1) unsupported for window '{}'.",
                negotiated_version, MIN_VERSION_SKIP_SWITCHER, label
            );
        }

        // Flush and roundtrip on our isolated private queue so KWin applies both flags immediately
        // and any protocol errors are logged explicitly without disturbing GTK's event queue.
        match ctx.event_queue.roundtrip(&mut ctx.state) {
            Ok(_) => {
                eprintln!(
                    "[plasma-wayland] Confirmed KWin processed skip_taskbar & skip_switcher requests for window '{}' (wl_surface={:p}).",
                    label, surface_ptr
                );
            }
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] ERROR: Wayland roundtrip failed after sending Plasma hints for window '{}' (wl_surface={:p}): {}",
                    label, surface_ptr, err
                );
            }
        }

        ctx.active_surfaces.insert(
            label,
            BoundPlasmaSurface {
                surface_addr,
                plasma_surface,
            },
        );
    }

    /// Destroys and releases the `org_kde_plasma_surface` object when a GTK window unmaps or closes
    /// (on GTK3 Wayland, hiding a window destroys its `wl_surface`, and re-showing allocates a new one).
    pub fn release_window_surface(window_label: &str) {
        let Ok(mut guard) = manager().lock() else {
            return;
        };
        if let PlasmaManagerState::Ready(ctx) = &mut *guard {
            if let Some(bound) = ctx.active_surfaces.remove(window_label) {
                bound.plasma_surface.destroy();
                let _ = ctx.conn.flush();
                eprintln!(
                    "[plasma-wayland] Released org_kde_plasma_surface for unmapped/closed window '{}' (wl_surface=0x{:x}).",
                    window_label, bound.surface_addr
                );
            }
        }
    }

    /// Returns a human-readable diagnostic summary of native `org_kde_plasma_shell` protocol status.
    pub fn status_summary() -> String {
        let Ok(guard) = manager().lock() else {
            return "Wayland session: unable to read KDE Plasma Shell status.".to_string();
        };
        match &*guard {
            PlasmaManagerState::Ready(ctx) => {
                let v = ctx.state.negotiated_version.unwrap_or(0);
                let taskbar = if v >= MIN_VERSION_SKIP_TASKBAR {
                    "skip_taskbar"
                } else {
                    "no skip_taskbar"
                };
                let switcher = if v >= MIN_VERSION_SKIP_SWITCHER {
                    "skip_switcher"
                } else {
                    "no skip_switcher"
                };
                format!(
                    "Native KDE Plasma Wayland: org_kde_plasma_shell v{} active ({} + {}, {} bound surface(s))",
                    v,
                    taskbar,
                    switcher,
                    ctx.active_surfaces.len()
                )
            }
            PlasmaManagerState::Unavailable(reason) => {
                format!(
                    "Wayland session: {} (sticky notes/sidebar use native Wayland surfaces; KDE Plasma Shell protocol unavailable on this compositor).",
                    reason
                )
            }
            PlasmaManagerState::Uninitialized => {
                "Wayland session: org_kde_plasma_shell ready (will bind automatically when a sticky note or sidebar maps).".to_string()
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    use super::PlasmaWindowRole;
    use tauri::WebviewWindow;

    pub fn apply_to_window(_window: &WebviewWindow, _role: PlasmaWindowRole) {}

    pub fn release_window_surface(_window_label: &str) {}

    pub fn status_summary() -> String {
        "Non-Linux platform".to_string()
    }
}

pub use imp::{apply_to_window, release_window_surface, status_summary};

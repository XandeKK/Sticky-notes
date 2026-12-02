//! Native KDE Plasma Wayland integration via the `org_kde_plasma_shell` protocol.
//!
//! Associates each floating sticky note (`sticky-*`) and desktop sidebar (`sidebar`)
//! window's real Wayland `wl_surface` with an `org_kde_plasma_surface` object and sends:
//! - `set_skip_taskbar(1)` (protocol version >= 2)
//! - `set_skip_switcher(1)` (protocol version >= 5)
//! - `set_position(x, y)` (protocol version >= 1) for native screen-edge positioning
//!   of the desktop sidebar on KDE Plasma Wayland without relying on X11 APIs.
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

    const MIN_VERSION_SET_POSITION: u32 = 1;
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
    /// Kept alive until the GTK window unmaps or destroys so KWin retains skip_taskbar,
    /// skip_switcher, and native screen-edge positioning.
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

    enum PlasmaProtocolState {
        Uninitialized,
        Ready(ActivePlasmaContext),
        Unavailable(String),
    }

    struct PlasmaManager {
        protocol: PlasmaProtocolState,
        /// Target logical `(x, y)` coordinates requested per window label.
        /// Applied immediately when `org_kde_plasma_surface` is bound, and automatically
        /// re-applied if GTK3 recreates the `wl_surface` across hide/show cycles.
        desired_positions: HashMap<String, (i32, i32)>,
        last_position_status: String,
    }

    impl PlasmaManager {
        fn new() -> Self {
            Self {
                protocol: PlasmaProtocolState::Uninitialized,
                desired_positions: HashMap::new(),
                last_position_status:
                    "Wayland: awaiting sidebar surface mapping for org_kde_plasma_surface positioning."
                        .to_string(),
            }
        }
    }

    static PLASMA_MANAGER: OnceLock<Mutex<PlasmaManager>> = OnceLock::new();

    fn manager() -> &'static Mutex<PlasmaManager> {
        PLASMA_MANAGER.get_or_init(|| Mutex::new(PlasmaManager::new()))
    }

    /// Safely extracts the native Wayland `wl_display` and `wl_surface` pointers from a mapped
    /// Tauri GTK3 window using `raw-window-handle`.
    ///
    /// CRITICAL (tao 0.37.3 on GTK3 Wayland):
    /// `tao`'s `window_handle()` calls `NonNull::new_unchecked(gdk_wayland_window_get_wl_surface(...))`.
    /// On GTK3 Wayland, `gdk_wayland_window_get_wl_surface` returns NULL whenever the window is
    /// hidden, unmapped, unrealized, or destroyed, which triggers a panic inside `tao`.
    /// We therefore verify GTK/GDK lifecycle readiness BEFORE calling `display_handle()` or `window_handle()`.
    fn extract_wayland_handles(
        window: &WebviewWindow,
        role: PlasmaWindowRole,
    ) -> Option<(*mut c_void, *mut c_void)> {
        use gtk::prelude::WidgetExt;

        let label = window.label();

        let Ok(gtk_win) = window.gtk_window() else {
            eprintln!(
                "[plasma-wayland] Window '{}' ({}) has no gtk::ApplicationWindow; deferring handle access.",
                label,
                role.as_str()
            );
            return None;
        };

        let realized = gtk_win.is_realized();
        let mapped = gtk_win.is_mapped();
        let visible = gtk_win.is_visible();
        let gdk_ready = gtk_win
            .window()
            .map(|gdk_win| !gdk_win.is_destroyed() && gdk_win.is_visible())
            .unwrap_or(false);

        if !realized || !mapped || !visible || !gdk_ready {
            eprintln!(
                "[plasma-wayland] Window '{}' ({}) not mapped/visible yet (realized={}, mapped={}, visible={}, gdk_ready={}); deferring wl_surface access until GTK map.",
                label,
                role.as_str(),
                realized,
                mapped,
                visible,
                gdk_ready
            );
            return None;
        }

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
    fn ensure_initialized(protocol: &mut PlasmaProtocolState, display_ptr: *mut c_void) {
        if !matches!(protocol, PlasmaProtocolState::Uninitialized) {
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
            *protocol = PlasmaProtocolState::Unavailable(reason);
            return;
        }

        match (
            &state.plasma_shell,
            state.advertised_version,
            state.negotiated_version,
        ) {
            (Some(_), Some(advertised), Some(negotiated)) => {
                eprintln!(
                    "[plasma-wayland] org_kde_plasma_shell protocol available: compositor advertised v{}, negotiated v{} (set_position >= v{}: {}, skip_taskbar >= v{}: {}, skip_switcher >= v{}: {}).",
                    advertised,
                    negotiated,
                    MIN_VERSION_SET_POSITION,
                    negotiated >= MIN_VERSION_SET_POSITION,
                    MIN_VERSION_SKIP_TASKBAR,
                    negotiated >= MIN_VERSION_SKIP_TASKBAR,
                    MIN_VERSION_SKIP_SWITCHER,
                    negotiated >= MIN_VERSION_SKIP_SWITCHER
                );
                *protocol = PlasmaProtocolState::Ready(ActivePlasmaContext {
                    conn,
                    event_queue,
                    state,
                    active_surfaces: HashMap::new(),
                });
            }
            _ => {
                let reason = "org_kde_plasma_shell protocol is not advertised by this Wayland compositor".to_string();
                eprintln!("[plasma-wayland] {}", reason);
                *protocol = PlasmaProtocolState::Unavailable(reason);
            }
        }
    }

    /// Associates a mapped Tauri sticky-note or sidebar window's native Wayland `wl_surface`
    /// with `org_kde_plasma_surface` and sends `set_skip_taskbar(1)`, `set_skip_switcher(1)`,
    /// and any pending `set_position(x, y)` coordinates.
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
        let mgr = &mut *guard;

        ensure_initialized(&mut mgr.protocol, display_ptr);

        let desired_pos = mgr.desired_positions.get(&label).copied();
        let mut applied_pos_msg: Option<String> = None;

        let PlasmaProtocolState::Ready(ctx) = &mut mgr.protocol else {
            if let PlasmaProtocolState::Unavailable(reason) = &mgr.protocol {
                if desired_pos.is_some() {
                    mgr.last_position_status = format!(
                        "Wayland positioning unsupported by compositor ({})",
                        reason
                    );
                }
            }
            return;
        };

        // Prevent duplicate `org_kde_plasma_shell.get_surface` on the exact same `wl_surface`
        // (KWin raises a Wayland protocol error if two plasma surfaces are created for one wl_surface).
        let existing_addr = ctx.active_surfaces.get(&label).map(|b| b.surface_addr);
        if let Some(prev_addr) = existing_addr {
            if prev_addr == surface_addr {
                // Surface is already bound; still apply any pending position update if requested.
                if let Some((px, py)) = desired_pos {
                    if let Some(bound) = ctx.active_surfaces.get(&label) {
                        bound.plasma_surface.set_position(px, py);
                        match ctx.event_queue.roundtrip(&mut ctx.state) {
                            Ok(_) => {
                                eprintln!(
                                    "[plasma-wayland] Updated org_kde_plasma_surface.set_position({}, {}) for '{}' (wl_surface={:p}).",
                                    px, py, label, surface_ptr
                                );
                                applied_pos_msg = Some(format!(
                                    "Native KDE Plasma Wayland: org_kde_plasma_surface.set_position({}, {}) acknowledged",
                                    px, py
                                ));
                            }
                            Err(err) => {
                                eprintln!(
                                    "[plasma-wayland] ERROR: set_position({}, {}) roundtrip failed for '{}': {}",
                                    px, py, label, err
                                );
                                applied_pos_msg = Some(format!(
                                    "Wayland set_position({}, {}) failed: {}",
                                    px, py, err
                                ));
                            }
                        }
                    }
                }
                if let Some(msg) = applied_pos_msg {
                    mgr.last_position_status = msg;
                }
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
        let surface_id =
            match unsafe { ObjectId::from_ptr(WlSurface::interface(), surface_ptr.cast()) } {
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

        // Apply any queued screen-edge position on the same atomic roundtrip
        if let Some((px, py)) = desired_pos {
            if negotiated_version >= MIN_VERSION_SET_POSITION {
                plasma_surface.set_position(px, py);
                eprintln!(
                    "[plasma-wayland] Sent org_kde_plasma_surface.set_position({}, {}) for window '{}' ({}, wl_surface={:p}).",
                    px,
                    py,
                    label,
                    role.as_str(),
                    surface_ptr
                );
            }
        }

        // Flush and roundtrip on our isolated private queue so KWin applies all flags immediately
        // and any protocol errors are logged explicitly without disturbing GTK's event queue.
        match ctx.event_queue.roundtrip(&mut ctx.state) {
            Ok(_) => {
                eprintln!(
                    "[plasma-wayland] Confirmed KWin processed Plasma surface requests for window '{}' (wl_surface={:p}).",
                    label, surface_ptr
                );
                if let Some((px, py)) = desired_pos {
                    applied_pos_msg = Some(format!(
                        "Native KDE Plasma Wayland: org_kde_plasma_surface.set_position({}, {}) acknowledged",
                        px, py
                    ));
                }
            }
            Err(err) => {
                eprintln!(
                    "[plasma-wayland] ERROR: Wayland roundtrip failed after sending Plasma hints for window '{}' (wl_surface={:p}): {}",
                    label, surface_ptr, err
                );
                if let Some((px, py)) = desired_pos {
                    applied_pos_msg = Some(format!(
                        "Wayland set_position({}, {}) failed: {}",
                        px, py, err
                    ));
                }
            }
        }

        ctx.active_surfaces.insert(
            label,
            BoundPlasmaSurface {
                surface_addr,
                plasma_surface,
            },
        );

        if let Some(msg) = applied_pos_msg {
            mgr.last_position_status = msg;
        }
    }

    /// Stores desired logical `(x, y)` coordinates in memory without accessing native GTK/Wayland
    /// handles. Applied automatically as soon as GTK maps the window's `wl_surface`.
    pub fn set_desired_position(window_label: &str, x: i32, y: i32) {
        if window_label == "main" {
            return;
        }
        if let Ok(mut guard) = manager().lock() {
            guard
                .desired_positions
                .insert(window_label.to_string(), (x, y));
        }
    }

    /// Positions a Wayland window natively using `org_kde_plasma_surface.set_position(x, y)`.
    /// Coordinates are logical desktop coordinates matching KWin's global output layout.
    /// Never calls `window_handle()` on an unmapped/hidden window and never silently fakes success.
    pub fn set_window_position(
        window: &WebviewWindow,
        role: PlasmaWindowRole,
        x: i32,
        y: i32,
    ) -> Result<String, String> {
        let label = window.label().to_string();
        if label == "main" {
            return Err("Main window positioning is managed by the compositor.".to_string());
        }

        {
            let Ok(mut guard) = manager().lock() else {
                return Err("Failed to lock Plasma Wayland state mutex.".to_string());
            };
            let mgr = &mut *guard;
            mgr.desired_positions.insert(label.clone(), (x, y));

            match &mut mgr.protocol {
                PlasmaProtocolState::Ready(ctx) => {
                    if let Some(bound) = ctx.active_surfaces.get(&label) {
                        let negotiated = ctx.state.negotiated_version.unwrap_or(0);
                        if negotiated < MIN_VERSION_SET_POSITION {
                            let err = format!(
                                "Negotiated org_kde_plasma_shell v{} does not support set_position.",
                                negotiated
                            );
                            eprintln!("[plasma-wayland] ERROR: {}", err);
                            mgr.last_position_status = err.clone();
                            return Err(err);
                        }
                        let addr = bound.surface_addr;
                        bound.plasma_surface.set_position(x, y);
                        return match ctx.event_queue.roundtrip(&mut ctx.state) {
                            Ok(_) => {
                                let msg = format!(
                                    "Native KDE Plasma Wayland: org_kde_plasma_surface.set_position({}, {}) acknowledged",
                                    x, y
                                );
                                eprintln!(
                                    "[plasma-wayland] {} for '{}' (wl_surface=0x{:x}).",
                                    msg, label, addr
                                );
                                mgr.last_position_status = msg.clone();
                                Ok(msg)
                            }
                            Err(err) => {
                                let msg = format!(
                                    "org_kde_plasma_surface.set_position({}, {}) roundtrip error: {}",
                                    x, y, err
                                );
                                eprintln!("[plasma-wayland] ERROR: {} for '{}'.", msg, label);
                                mgr.last_position_status = msg.clone();
                                Err(msg)
                            }
                        };
                    }
                    // Surface not yet in `active_surfaces`: defer safely to GTK main thread below.
                }
                PlasmaProtocolState::Unavailable(reason) => {
                    let msg = format!(
                        "Compositor does not expose org_kde_plasma_shell; native Wayland positioning rejected ({})",
                        reason
                    );
                    eprintln!("[plasma-wayland] WARNING: {} for '{}' -> ({}, {}).", msg, label, x, y);
                    mgr.last_position_status = msg.clone();
                    return Err(msg);
                }
                PlasmaProtocolState::Uninitialized => {
                    // Defer bind + position safely to GTK main thread below.
                }
            }
        }

        // Dispatch bind + position on the GTK main thread ONLY if the window is currently mapped.
        // If hidden/unmapped, `connect_map` will bind & apply `(x, y)` automatically on next show.
        let win_for_main = window.clone();
        let _ = window.run_on_main_thread(move || {
            use gtk::prelude::WidgetExt;
            if let Ok(gtk_win) = win_for_main.gtk_window() {
                if gtk_win.is_realized() && gtk_win.is_mapped() && gtk_win.is_visible() {
                    apply_to_window(&win_for_main, role);
                }
            }
        });

        let msg = format!(
            "Queued org_kde_plasma_surface.set_position({}, {}) for '{}' (applies automatically when mapped)",
            x, y, label
        );
        eprintln!("[plasma-wayland] {}", msg);
        Ok(msg)
    }

    /// Destroys and releases the `org_kde_plasma_surface` object when a GTK window unmaps or closes
    /// (on GTK3 Wayland, hiding a window destroys its `wl_surface`, and re-showing allocates a new one).
    pub fn release_window_surface(window_label: &str) {
        let Ok(mut guard) = manager().lock() else {
            return;
        };
        if let PlasmaProtocolState::Ready(ctx) = &mut guard.protocol {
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
        match &guard.protocol {
            PlasmaProtocolState::Ready(ctx) => {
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
            PlasmaProtocolState::Unavailable(reason) => {
                format!(
                    "Wayland session: {} (sticky notes/sidebar use native Wayland surfaces; KDE Plasma Shell protocol unavailable on this compositor).",
                    reason
                )
            }
            PlasmaProtocolState::Uninitialized => {
                "Wayland session: org_kde_plasma_shell ready (will bind automatically when a sticky note or sidebar maps).".to_string()
            }
        }
    }

    pub fn last_position_status() -> String {
        let Ok(guard) = manager().lock() else {
            return "Wayland: unable to read positioning status.".to_string();
        };
        guard.last_position_status.clone()
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    use super::PlasmaWindowRole;
    use tauri::WebviewWindow;

    pub fn apply_to_window(_window: &WebviewWindow, _role: PlasmaWindowRole) {}

    pub fn set_desired_position(_window_label: &str, _x: i32, _y: i32) {}

    pub fn set_window_position(
        _window: &WebviewWindow,
        _role: PlasmaWindowRole,
        _x: i32,
        _y: i32,
    ) -> Result<String, String> {
        Err("Wayland positioning is Linux-only.".to_string())
    }

    pub fn release_window_surface(_window_label: &str) {}

    pub fn status_summary() -> String {
        "Non-Linux platform".to_string()
    }

    pub fn last_position_status() -> String {
        "Non-Linux platform".to_string()
    }
}

pub use imp::{
    apply_to_window, last_position_status, release_window_surface, set_desired_position,
    set_window_position, status_summary,
};

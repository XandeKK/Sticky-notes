use std::env;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Detects Linux display server session (`wayland` vs `x11`) so window placement
/// and transparency behavior gracefully adapt between GNOME/KDE Wayland and X11.
pub fn is_wayland_session() -> bool {
    env::var("XDG_SESSION_TYPE")
        .map(|v| v.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
        || env::var("WAYLAND_DISPLAY").is_ok()
}

/// Opens, focuses, toggles always-on-top, or closes an independent native floating
/// sticky note window on Linux desktops.
pub fn manage_floating_note_window(
    app: &AppHandle,
    note_id: &str,
    action: &str,
) -> Result<(), String> {
    let label = format!("sticky-{}", note_id);

    match action {
        "open" => {
            if let Some(existing) = app.get_webview_window(&label) {
                let _ = existing.unminimize();
                let _ = existing.show();
                let _ = existing.set_focus();
                return Ok(());
            }

            let url = WebviewUrl::App(format!("index.html?note={}", note_id).into());
            let mut builder = WebviewWindowBuilder::new(app, &label, url)
                .title("Sticky Note")
                .inner_size(340.0, 390.0)
                .min_inner_size(250.0, 190.0)
                .resizable(true)
                .decorations(false)
                .transparent(true)
                .skip_taskbar(true);

            // On X11, absolute positioning is supported directly; on Wayland the compositor manages placement.
            if !is_wayland_session() {
                builder = builder.position(120.0, 120.0);
            }

            builder.build().map_err(|e| e.to_string())?;
            Ok(())
        }
        "toggle_top" => {
            if let Some(win) = app.get_webview_window(&label) {
                let current = win.is_always_on_top().unwrap_or(false);
                win.set_always_on_top(!current).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "close" => {
            if let Some(win) = app.get_webview_window(&label) {
                win.close().map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

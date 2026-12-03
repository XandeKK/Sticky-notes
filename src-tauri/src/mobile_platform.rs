use crate::models::SystemInfo;

/// Android / mobile platform runtime diagnostics.
/// Isolated from Linux desktop GTK/Wayland window management (`windows.rs`, `linux_wm.rs`).
pub fn collect_mobile_system_info(db_path: String) -> SystemInfo {
    SystemInfo {
        display_server: "Android WebView".to_string(),
        desktop_env: "Android".to_string(),
        db_path,
        alt_tab_behavior: "Conventional single-window Android app".to_string(),
        sidebar_position_status: "Not used on mobile (native bottom navigation)".to_string(),
        monitors: Vec::new(),
    }
}

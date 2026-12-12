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

/// Native JNI entrypoint invoked by Android WorkManager (`BackgroundSyncWorker`) via
/// `io.smartstickynotes.linux.BackgroundSyncBridge.nativeRunBackgroundSyncAndReminders(dbPath)`.
///
/// Runs a headless incremental LAN sync with the paired Linux PC (if reachable) and evaluates
/// any due weekday/monthly/daily task reminders — all WITHOUT requiring the user to open the app!
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_io_smartstickynotes_linux_BackgroundSyncBridge_nativeRunBackgroundSyncAndReminders<
    'local,
>(
    mut env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    db_path_jstr: jni::objects::JString<'local>,
) -> jni::sys::jstring {
    let fallback_json = |err: String| -> String {
        serde_json::json!({
            "synced": false,
            "syncError": err,
            "pushedCount": 0,
            "pulledAdded": 0,
            "pulledUpdated": 0,
            "pulledDeleted": 0,
            "reminders": []
        })
        .to_string()
    };

    let db_path: String = match env.get_string(&db_path_jstr) {
        Ok(s) => s.into(),
        Err(e) => {
            let out = fallback_json(format!("Invalid dbPath argument: {}", e));
            return env
                .new_string(out)
                .map(|s| s.into_raw())
                .unwrap_or(std::ptr::null_mut());
        }
    };

    let json_result = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => match rt.block_on(
                crate::sync_transport::run_headless_background_sync_and_reminders(
                    std::path::PathBuf::from(db_path),
                ),
            ) {
                Ok(outcome) => serde_json::to_string(&outcome)
                    .unwrap_or_else(|e| fallback_json(format!("Serialization error: {}", e))),
                Err(e) => fallback_json(e),
            },
            Err(e) => fallback_json(format!("Failed to initialize background runtime: {}", e)),
        }
    })) {
        Ok(res) => res,
        Err(_) => fallback_json("Background sync worker recovered from an unexpected error".to_string()),
    };

    env.new_string(json_result)
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

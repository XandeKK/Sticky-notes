# Smart Sticky Notes — Android Setup & Build Guide (Tauri 2)

This repository builds **both** the native **Linux desktop** application (KDE Plasma 6 Wayland / X11, GTK3, edge sidebar, floating multi-window notes) and the **Android** mobile application from a single Tauri 2 + Rust + SQLite + Vanilla JS codebase.

---

## 1. Prerequisites

Install the following tools on your Linux development machine:

1. **Node.js 20+** and `npm`
2. **Rust toolchain** (`rustup`, `rustc`, `cargo`)
3. **Android Rust compilation targets**:
   ```bash
   rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
   ```
4. **Java Development Kit (JDK 17 or 21)**:
   - Fedora: `sudo dnf install java-17-openjdk-devel`
   - Arch: `sudo pacman -S jdk17-openjdk`
   - Ubuntu/Debian: `sudo apt install openjdk-17-jdk`
5. **Android Studio** (or Android Command-Line Tools) with:
   - Android SDK Platform (API 34 or API 35)
   - Android SDK Build-Tools
   - Android SDK Platform-Tools (`adb`)
   - **Android NDK** (Side-by-side, e.g. `27.x` or `26.x`) — required to cross-compile Rust and bundled SQLite (`rusqlite`)
6. **Environment variables** (add to `~/.bashrc` or `~/.zshrc`):
   ```bash
   export JAVA_HOME=/usr/lib/jvm/java-17-openjdk
   export ANDROID_HOME="$HOME/Android/Sdk"
   export NDK_HOME="$ANDROID_HOME/ndk/$(ls -1 "$ANDROID_HOME/ndk" | sort -V | tail -n 1)"
   export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
   ```

---

## 2. Initialize Android Project (First Time Only)

Install JS dependencies and generate the Tauri 2 Gradle Android project under `src-tauri/gen/android`:

```bash
npm install
npm run tauri:android:init
```

`src-tauri/tauri.android.conf.json` automatically configures the Android WebView to load `mobile.html` and sets `minSdkVersion = 24` (Android 7.0+).

---

## 3. Run on Android Emulator or Physical Device

Connect an Android phone with **USB Debugging** enabled (or start an Android Emulator) and verify with `adb devices`, then run:

```bash
npm run tauri:android:dev
```

---

## 4. Build Installable APKs

### Debug APK (ready to install immediately via `adb install`)
```bash
npm run tauri:android:build:debug
```

### Universal APK (release build — unsigned until signed with your keystore)
```bash
npm run tauri:android:build:apk
```

### Play Store AAB + APK bundle
```bash
npm run tauri:android:build
```

### Generated APK Output Locations
- **Debug universal APK**:
  `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`
- **Release universal APK**:
  `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`

Install onto a connected device:
```bash
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

---

## 5. Local Data & Platform Isolation

- **Android SQLite path**: `<app_local_data_dir>/notes.db` (Android private internal storage, e.g. `/data/user/0/io.smartstickynotes.linux/files/notes.db`).
- **Linux SQLite path**: `~/.local/share/smart-sticky-notes/notes.db` (unchanged).
- **Linux desktop build remains intact**:
  ```bash
  npm run tauri dev
  npm run tauri build
  ```
- **Future Linux ↔ Android LAN Sync**: Both platforms maintain identical SQLite schemas plus `sync_device`, `sync_metadata` (UUIDs, monotonic versions, origin device ID, tombstones, change cursor), and `sync_cursors`. Manual sync remains explicitly disabled in the UI until the Phase 2 LAN pairing and transport layer is implemented.

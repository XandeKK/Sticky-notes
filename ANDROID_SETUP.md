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

### Debug APK (signed automatically with the Android debug keystore)
```bash
npm run tauri:android:build:debug
```
Output:
- `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`

---

### Production Release Signing (Required for Installable Release APKs)

By default, Tauri 2 generates an unconfigured Gradle `release` build type that produces `app-universal-release-unsigned.apk`, which Android rejects with `INSTALL_PARSE_FAILED_NO_CERTIFICATES`.

This repository includes `scripts/configure-android-signing.mjs`, which configures `src-tauri/gen/android/app/build.gradle.kts` to sign `release` builds with your dedicated production keystore while leaving `debug` signing, `applicationId` (`io.smartstickynotes.linux`), version metadata, permissions, and SQLite data untouched.

#### Step 1: Generate a dedicated production keystore (run once and back up safely)

Store the keystore **outside** the Git repository and reuse the **same** keystore for all future releases so Android permits in-place upgrades (`adb install -r`):

```bash
mkdir -p "$HOME/.config/smart-sticky-notes/android-keys"
chmod 700 "$HOME/.config/smart-sticky-notes/android-keys"

keytool -genkeypair -v \
  -keystore "$HOME/.config/smart-sticky-notes/android-keys/smart-sticky-notes-release.jks" \
  -storetype PKCS12 \
  -keyalg RSA \
  -keysize 4096 \
  -validity 10000 \
  -alias smart-sticky-notes
```

#### Step 2: Provide signing credentials (choose Option A or Option B)

**Option A — Untracked `keystore.properties` file (recommended for local builds):**
```bash
cp src-tauri/keystore.properties.example src-tauri/gen/android/keystore.properties
chmod 600 src-tauri/gen/android/keystore.properties
```
Edit `src-tauri/gen/android/keystore.properties` with your real keystore path, alias, and passwords (`keystore.properties`, `*.jks`, and `*.keystore` are all gitignored).

**Option B — Environment variables (no passwords written inside the project tree):**
```bash
export ANDROID_KEYSTORE_PATH="$HOME/.config/smart-sticky-notes/android-keys/smart-sticky-notes-release.jks"
export ANDROID_KEYSTORE_PASSWORD="your-keystore-password"
export ANDROID_KEY_ALIAS="smart-sticky-notes"
export ANDROID_KEY_PASSWORD="your-key-password"
```
*(If `ANDROID_KEY_PASSWORD` is omitted, Gradle defaults to `ANDROID_KEYSTORE_PASSWORD`, which matches PKCS12 keystores.)*

#### Step 3: Apply signing config & build the signed release APK

```bash
npm run tauri:android:signing:setup
npm run tauri:android:build:apk
```
*(Or `npm run tauri:android:build` to build both the signed AAB and signed APK.)*

### Output Artifact Distinction (Signed vs. Unsigned)
- **Signed Release Universal APK (installable):**
  `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk`
- **Signed Release Play Store AAB:**
  `src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab`
- **Debug Universal APK (independent debug keystore):**
  `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`
- **Unsigned APK (`app-universal-release-unsigned.apk`):**
  Only produced when release signing is missing; blocked automatically by `configure-android-signing.mjs` and Gradle release checks so you never accidentally install an unsigned build.

### Verify APK Signature & Install Locally

```bash
APKSIGNER="$(find "$ANDROID_HOME/build-tools" -name apksigner | sort -V | tail -n 1)"
"$APKSIGNER" verify --verbose --print-certs \
  src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk

adb install -r \
  src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

> **Note when migrating from a Debug APK to your first Signed Release APK:** Android rejects switching signers on the same `applicationId` (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`). Export a JSON backup in **Settings → Export JSON**, run `adb uninstall io.smartstickynotes.linux` once, install `app-universal-release.apk`, and re-import your JSON backup. Every subsequent release signed with the same production keystore will upgrade cleanly in-place with `adb install -r` while preserving your SQLite database.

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

# Smart Sticky Notes – Native Linux Desktop Application

A lightweight, offline-first **Linux desktop Sticky Notes & Recurring Checklist application** built with **Tauri 2.x, Rust, SQLite, HTML5, CSS3, and Vanilla JavaScript**.

Each sticky note runs as its own independent, frameless floating Linux desktop window directly on your desktop (GNOME, KDE Plasma, X11, and Wayland) — never confined to a browser tab.

---

## Project Architecture

- **`src-tauri/`** — Native Rust + Tauri 2.x backend
  - `src/main.rs` — Tauri 2 entry point, IPC command handlers, global shortcut (`Ctrl+Alt+N`), autostart, notifications, and multi-window startup restoration
  - `src/windows.rs` — Independent floating sticky note window spawning (`WebviewWindowBuilder`), native position/size persistence on move/resize, hide-on-close, always-on-top, shade/minimize, and X11/Wayland session awareness
  - `src/db.rs` & `migrations/001_init.sql` — Local SQLite database (`~/.local/share/smart-sticky-notes/notes.db`) storing notes, window geometry, tasks, period-keyed completion history, and preferences
  - `src/recurrence.rs` — Timezone-safe local-date period key engine (`daily:YYYY-MM-DD`, `weekly:YYYY-MM-DD`, `monthly:YYYY-MM`)
  - `src/tray.rs` — Native Linux system tray menu (`New Sticky Note`, `New Daily Checklist`, `Show All Notes`, `Hide All Notes`, `Open Notes Manager`, `Quit`)
  - `capabilities/default.json` — Tauri 2 ACL permissions for `main` and `sticky-*` windows
- **Frontend (rendered inside Tauri's native WebView — pure HTML5, CSS3, Vanilla JS)**
  - `index.html` + `src/js/manager.js` — Compact native Notes Manager window (overview, progress rings, search, history, archive, settings)
  - `note.html` + `src/js/note-window.js` — Independent floating desktop Sticky Note window (plain text or interactive Daily/Weekly/Monthly checklist with drag-and-drop tasks)
  - `src/js/api.js` — Tauri 2 IPC & cross-window event bridge
  - `src/js/recurrence.js` — Local-date recurrence helpers
  - `src/styles/` — Pure CSS3 stylesheets (`base.css`, `manager.css`, `note.css`) with Light & Dark themes and 6 paper palettes

---

## Linux Prerequisites

1. **Node.js** (v20+) and **Rust** (`rustup` / `cargo`).
2. **Linux WebKitGTK & System Tray Libraries**:
   - **Ubuntu / Debian**:
     ```bash
     sudo apt update
     sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
       libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
     ```
   - **Fedora**:
     ```bash
     sudo dnf install webkit2gtk4.1-devel openssl-devel curl wget file \
       libappindicator-gtk3-devel librsvg2-devel libxdo-devel
     ```
   - **Arch Linux**:
     ```bash
     sudo pacman -S webkit2gtk-4.1 base-devel curl wget file openssl \
       appmenu-gtk-module libappindicator-gtk3 librsvg xdotool
     ```

---

## Running & Building on Linux

### 1. Install Dependencies

```bash
npm install
```

### 2. Launch in Development Mode (Native Desktop Windows)

```bash
npm run tauri dev
```

This launches the native **Smart Sticky Notes** manager window, places an icon in your Linux system tray, registers `Ctrl+Alt+N` globally, and spawns your saved sticky notes directly on your Linux desktop.

### 3. Build Distributable Linux Packages (`.deb` and `.AppImage`)

```bash
npm run tauri build
```

Generated Linux installers will be located in:
- `src-tauri/target/release/bundle/deb/` (`.deb` package for Debian/Ubuntu)
- `src-tauri/target/release/bundle/appimage/` (`.AppImage` universal Linux binary)

---

## Using the Desktop Application

- **Floating Sticky Notes**: Drag any note by its top title bar to move it anywhere on your Linux desktop, drag edges/corners to resize, click the **Pin** button for Always-on-Top, click **Palette** to change color/opacity, click **Chevron** to shade/collapse the native window, or click **×** to hide it without deleting content.
- **Interactive Recurring Checklists**: Directly inside any floating checklist window, check off tasks for the current local Day, Week, or Month, add tasks with optional details, edit inline, filter **All / Pending / Done**, and drag-and-drop to reorder.
- **Automatic Resets & History**: Completion records are saved per local period key in SQLite. When a new day, week (configured reset day), or month starts, tasks automatically reset while all past periods stay browsable under **History** in the Manager window.
- **System Tray & Global Shortcut**: Press `Ctrl+Alt+N` anywhere on your desktop to spawn a new floating sticky note, or use the system tray icon to show/hide all notes, create a note/checklist, open the Manager window, or quit cleanly.
- **Offline SQLite Database**: Stored at `~/.local/share/smart-sticky-notes/notes.db`. Full JSON backup export and import are available in **Settings**.

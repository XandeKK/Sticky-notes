# Smart Sticky Notes – Native Linux Desktop Application

A lightweight, offline-first **Linux desktop Sticky Notes & Recurring Checklist application** built with **Tauri 2.x, Rust, SQLite, HTML5, CSS3, and Vanilla JavaScript**.

Each sticky note runs as an independent, frameless floating desktop widget, paired with a discreet **Desktop Edge Sidebar** quick-access launcher and a compact **Notes Manager** window — designed to integrate cleanly with Linux desktops (GNOME, KDE Plasma, X11, and Wayland).

---

## Project Architecture

- **`src-tauri/`** — Native Rust + Tauri 2.x backend
  - `src/main.rs` — Tauri 2 entry point, IPC command handlers, global shortcut (`Ctrl+Alt+N`), XDG autostart, native notifications, and independent startup restoration for the sidebar and floating notes
  - `src/linux_wm.rs` — Native Linux GTK3 / GDK / X11 EWMH window-type and switcher-exclusion hints (`UTILITY`, `DOCK`, `SKIP_TASKBAR`, `SKIP_PAGER`, `STICKY`) applied prior to window mapping
  - `src/windows.rs` — Independent window lifecycles for the **Desktop Sidebar** (`sidebar`), **Floating Sticky Notes** (`sticky-*`), and **Manager Window** (`main`), with native monitor-edge positioning, smooth hover resize, position/dimension persistence, and single-instance note focus
  - `src/db.rs` & `migrations/001_init.sql` — Local SQLite database (`~/.local/share/smart-sticky-notes/notes.db`) storing notes, window geometry, tasks, period-keyed completion history, and preferences
  - `src/recurrence.rs` — Timezone-safe local-date period key engine (`daily:YYYY-MM-DD`, `weekly:YYYY-MM-DD`, `monthly:YYYY-MM`)
  - `src/tray.rs` — Native Linux system tray menu (`New Sticky Note`, `New Daily Checklist`, `Show / Hide Desktop Sidebar`, `Show All Notes`, `Hide All Notes`, `Open Notes Manager`, `Quit`)
  - `capabilities/default.json` — Tauri 2 ACL permissions for `main`, `sidebar`, and `sticky-*` windows
- **Frontend (pure HTML5, CSS3, Vanilla JS inside Tauri's native WebView)**
  - `sidebar.html` + `src/js/sidebar.js` — Discreet edge-docked quick-access launcher (collapsed rail + hover/click expanded panel with Daily/Weekly/Monthly indicators, note launcher, pin toggle, and settings button)
  - `note.html` + `src/js/note-window.js` — Independent floating desktop Sticky Note window (plain text or interactive Daily/Weekly/Monthly checklist with drag-and-drop tasks)
  - `index.html` + `src/js/manager.js` — Compact native Notes Manager window (overview, progress rings, search, history, archive, sidebar & system settings)
  - `src/js/api.js` — Tauri 2 IPC & cross-window event bridge
  - `src/styles/` — Pure CSS3 stylesheets (`base.css`, `manager.css`, `note.css`, `sidebar.css`) with Light & Dark themes and 6 paper palettes

---

## Desktop Edge Sidebar

- Attaches to the **right edge** of your Linux desktop by default (configurable to **left** or **right** in **Settings**), vertically centered with a configurable **vertical offset**.
- Collapses to a discreet `44px` translucent edge rail displaying minimal **D / W / M** progress bars so it stays unobtrusive while you work in other apps.
- Uses native DOM `mouseenter` / `mouseleave` and click events (zero mouse-polling background loops) to smoothly expand to your configured width (`220px`–`380px`) and auto-collapse after a short delay unless **Pinned**.
- Clicking any note opens it or focuses its existing window (never creates duplicates).
- Has a completely independent lifecycle: closing the Notes Manager window hides it to the system tray without closing the sidebar or open sticky notes.

---

## Linux ALT+TAB Exclusion (X11 vs. Wayland)

Sticky notes and the Desktop Edge Sidebar are configured in `src-tauri/src/linux_wm.rs` **before window mapping** so they behave like desktop widgets rather than regular application windows, while keeping the Main Manager window accessible in normal application switching:

- **X11 (GNOME X11, KDE Plasma X11, XFCE, Cinnamon, MATE)**:
  - **Sticky Notes (`sticky-*`)**: `_NET_WM_WINDOW_TYPE_UTILITY` + `_NET_WM_STATE_SKIP_TASKBAR` + `_NET_WM_STATE_SKIP_PAGER` (excluded from ALT+TAB and taskbar while remaining draggable, resizable, keyboard-focusable for typing, and independently supporting Always-on-Top).
  - **Desktop Sidebar (`sidebar`)**: `_NET_WM_WINDOW_TYPE_DOCK` + `_NET_WM_STATE_SKIP_TASKBAR` + `_NET_WM_STATE_SKIP_PAGER` + `_NET_WM_STATE_STICKY` (excluded from ALT+TAB/taskbar/overview and present across all workspaces).
- **Wayland (GNOME Wayland & KDE Plasma Wayland)**:
  - GTK skip-taskbar, skip-pager, utility/dock hints, and window roles (`smart-sticky-note`, `smart-sticky-sidebar`) are applied.
  - Because Wayland's `xdg-shell` protocol intentionally restricts client applications from controlling global edge coordinates or overriding compositor ALT+TAB switchers (especially on GNOME Mutter, which does not implement `wlr-layer-shell`), you have two practical options if your Wayland compositor still shows sticky notes in ALT+TAB:
    1. **Launch via XWayland** for full EWMH ALT+TAB exclusion and exact screen-edge anchoring:
       ```bash
       GDK_BACKEND=x11 smart-sticky-notes
       ```
    2. **KDE Plasma Wayland Window Rule**: In *System Settings → Window Management → Window Rules*, add a rule matching window class `smart-sticky-notes` and window title/role (`smart-sticky-note` / `smart-sticky-sidebar`), then set **Skip switcher = Force Yes** and **Skip taskbar = Force Yes**.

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

```bash
# 1. Install Node dependencies
npm install

# 2. Launch native desktop application in development mode
npm run tauri dev

# 3. Build distributable Linux packages (.deb and .AppImage)
npm run tauri build
```

Generated installers will be located in `src-tauri/target/release/bundle/deb/` and `src-tauri/target/release/bundle/appimage/`.

# Smart Sticky Notes – Native Linux Desktop Application

A lightweight, offline-first **Linux desktop Sticky Notes & Recurring Checklist application** built with **Tauri 2.x, Rust, SQLite, HTML5, CSS3, and Vanilla JavaScript**.

Each sticky note runs as an independent, frameless floating desktop widget, paired with a discreet **Desktop Edge Sidebar** quick-access launcher and a compact **Notes Manager** window — designed to integrate cleanly with Linux desktops (GNOME, KDE Plasma, X11, and Wayland).

---

## Project Architecture

- **`src-tauri/`** — Native Rust + Tauri 2.x backend
  - `src/main.rs` — Tauri 2 entry point, IPC command handlers, global shortcut (`Ctrl+Alt+N`), XDG autostart, native notifications, and independent startup restoration for the sidebar and floating notes
  - `src/plasma_wayland.rs` — Native KDE Plasma Wayland client implementing `org_kde_plasma_shell` / `org_kde_plasma_surface` (`set_skip_taskbar(1)` and `set_skip_switcher(1)`) directly on each mapped sticky note and sidebar `wl_surface` using `wayland-client` + `wayland-protocols-plasma` + `raw-window-handle`
  - `src/linux_wm.rs` — Wayland vs. X11 window management dispatcher: attaches GTK3 Wayland `map`/`unmap`/`destroy` lifecycle hooks to `plasma_wayland` on Wayland (zero X11-only calls on Wayland), and applies EWMH `UTILITY`/`DOCK` + `SKIP_TASKBAR` + `SKIP_PAGER` hints on X11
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

- Attaches to the **right** or **left** edge of any connected monitor (multi-monitor selector in **Settings**), with configurable **horizontal alignment** (flush to edge or floating with gap), **edge offset** (`0`–`64px`), **vertical alignment** (`top` / `center` / `bottom`), and **vertical fine offset** (`-300px`..`+300px`), always clamped within visible monitor bounds and automatically recalculated on resolution, scale-factor, or monitor changes.
- **Native Auto-Hide / Show**: Collapses into a discreet visible activation strip (`14px`–`64px` configurable collapsed width) so you never lose access at the screen edge. Hovering or clicking expands the native Tauri window smoothly (widening before shifting on the right edge to prevent pointer-leave flicker); leaving starts a configurable collapse delay (`150ms`–`2000ms`) that cancels immediately if the pointer returns. Click interactions keep the drawer open until you launch a note or click away, and **Pin** disables auto-collapsing.
- Clicking any note opens it or focuses its existing window (never creates duplicates).
- Has a completely independent lifecycle: closing the Notes Manager window hides it to the system tray without closing the sidebar or open sticky notes.

---

## Linux Taskbar, ALT+TAB & Native Wayland Positioning (KDE Plasma 6.8+ & X11)

Smart Sticky Notes detects **Wayland vs. X11** at runtime and applies native window management per window role without relying on manual Window Rules or external shell scripts:

- **KDE Plasma 6.8+ Wayland (Native `org_kde_plasma_shell` protocol)**:
  - No manual KWin Window Rules required.
  - Uses `wayland-client` (in guest mode on GTK's `wl_display` with an isolated event queue) and `wayland-protocols-plasma` to bind `org_kde_plasma_shell` and associate each mapped window's real `wl_surface` (`raw-window-handle`) with an `org_kde_plasma_surface`.
  - **Sticky Notes (`sticky-*`)**: `set_skip_taskbar(1)` + `set_skip_switcher(1)` (hidden from taskbar and ALT+TAB; automatically re-bound whenever GTK3 recreates a `wl_surface` on hide/show).
  - **Desktop Sidebar (`sidebar`)**: `set_skip_taskbar(1)` + `set_skip_switcher(1)` plus native `org_kde_plasma_surface.set_position(x, y)` for accurate left/right/vertical/multi-monitor edge positioning on Wayland (never uses X11-only positioning APIs on Wayland and reports honest compositor status in **Settings**).
  - **Main Manager Window (`main`)**: untouched — keeps normal KDE taskbar and ALT+TAB behavior.
  - **Diagnostic logs**: Run from a terminal (e.g., `npm run tauri dev` or `smart-sticky-notes`) to view `[plasma-wayland]`, `[sidebar-pos]`, and `[sidebar-hover]` logs confirming Wayland detection, monitor dimensions & scale factor, current/target coordinates, hover enter/leave + auto-hide timers, and `org_kde_plasma_surface` roundtrip acknowledgments.
- **X11 (KDE Plasma X11, GNOME X11, XFCE, Cinnamon, MATE)**:
  - **Sticky Notes (`sticky-*`)**: `_NET_WM_WINDOW_TYPE_UTILITY` + `_NET_WM_STATE_SKIP_TASKBAR` + `_NET_WM_STATE_SKIP_PAGER`.
  - **Desktop Sidebar (`sidebar`)**: `_NET_WM_WINDOW_TYPE_DOCK` + `_NET_WM_STATE_SKIP_TASKBAR` + `_NET_WM_STATE_SKIP_PAGER` + `_NET_WM_STATE_STICKY` + native X11 logical positioning.
  - **Main Manager Window (`main`)**: normal taskbar and ALT+TAB behavior.
- **Other Wayland compositors without `org_kde_plasma_shell` (e.g., GNOME Mutter)**:
  - Gracefully logs that `org_kde_plasma_shell` is not advertised without crashing or faking positioning success. You can optionally launch via XWayland (`GDK_BACKEND=x11 smart-sticky-notes`) if your compositor does not expose `org_kde_plasma_shell`.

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

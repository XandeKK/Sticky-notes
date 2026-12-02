# Smart Sticky Notes

A lightweight, offline-first sticky notes and recurring checklist desktop application for Linux (Tauri + Rust + SQLite), with an interactive web preview.

## Features at a Glance

- **Floating Sticky Notes & Dashboard**: Manage notes in an organized dashboard (**Overview**) or arrange them as draggable, resizable, pinnable floating windows (**Floating Desktop**).
- **Recurring Checklists (Daily, Weekly, Monthly)**: Track recurring tasks with automatic local-date period resets and circular + bar progress indicators.
- **Preserved Completion History**: Task completions are stored per local recurrence period (`daily:YYYY-MM-DD`, `weekly:YYYY-MM-DD`, `monthly:YYYY-MM`), so resets never erase past records.
- **Full Task Management**: Add, inline-edit, add optional details, filter **All / Pending / Done**, and reorder tasks with drag-and-drop.
- **Offline Storage & Backups**: Persists automatically to local SQLite (`~/.local/share/smart-sticky-notes/notes.db`) on Linux or browser local storage in the web preview, with JSON export and import.
- **Light & Dark Themes**: Curated soft paper color themes (`Paper`, `Butter`, `Sage`, `Sky`, `Blush`, `Mist`) calibrated for both light and dark modes.

---

## How to Use the App

### 1. Creating Notes & Checklists
- Click **New Note** (or press `Alt + N`) to create a plain-text sticky note.
- Click **New Checklist** (or press `Alt + C`) to create a **Daily**, **Weekly**, or **Monthly** recurring checklist. You can choose a color theme, icon, and paste initial tasks (one per line).

### 2. Managing Tasks Inside a Checklist
- **Add tasks**: Type in the `Add a task...` field at the bottom of any checklist. Click `+ Details` to attach an optional note before pressing **Enter** or **Add**.
- **Complete / uncomplete**: Click the checkbox or task title to toggle completion for the current local period.
- **Filter tasks**: Switch between **All**, **Pending**, and **Done** tabs on any checklist.
- **Edit or delete**: Hover over a task and click the pencil icon to edit its title/details, or the trash icon to remove it.
- **Reorder tasks**: Drag any task by its left grip handle (or use the up/down arrows on hover).
- **Customize a checklist**: Double-click the title to rename it, or click the `...` menu to change its color theme, switch recurrence cadence, archive, or delete it.

### 3. Using the Floating Desktop View
- Open **Floating Desktop** in the sidebar (or press `Alt + D`), or click the layers icon on any dashboard card to jump straight to that note on the desktop.
- **Move**: Drag the note's top title bar.
- **Resize**: Drag the bottom-right corner handle.
- **Always on Top**: Click the **Pin** icon in the title bar to keep a note layered above other notes.
- **Color & Transparency**: Click the **Palette** icon in the title bar to switch colors or adjust note opacity.
- **Minimize / Hide**: Click the chevron to shade/collapse a note into its title bar, or click the eye-off icon to hide it into the sidebar **Hidden in Tray** list (click any hidden note there to restore it).
- **Tidy Layout**: Click **Tidy layout** in the top bar to neatly align all visible floating notes into a grid.

### 4. Reviewing Completion History & Testing Period Resets
- Open **History** in the sidebar and choose **Daily**, **Weekly**, or **Monthly**.
- Select any past period on the left to inspect which tasks were completed and which stayed pending.
- To verify automatic resets without waiting for midnight, use the `+1 Day`, `+1 Week`, or `+1 Month` buttons in the top bar of **History**, then click **Return to Today** when done.

### 5. Search, Archive, Preferences & Backups
- **Search**: Click the top-right search bar (or press `Ctrl + K`) to filter across note titles, note text, task titles, and task details.
- **Archive**: Archive old notes from their `...` menu to keep your workspace uncluttered while keeping historical records; restore them anytime from **Archive**.
- **Preferences**:
  - Toggle **Light / Dark** theme.
  - Set your **Weekly Checklist Reset Day** (Monday–Sunday).
  - Toggle **Incomplete Daily Task Reminders**, **Window Transparency**, **Start Minimized**, **Launch at Login**, and **X11 / Wayland** strategy.
  - Click **Export JSON** to download a full local backup, or **Import JSON** to restore one.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + N` | Create a new sticky note |
| `Alt + C` | Create a new recurring checklist |
| `Alt + D` | Switch to Floating Desktop view |
| `Ctrl + K` | Focus search bar |

---

## Running Locally (Web Preview)

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in your browser.

---

## Building the Native Linux Desktop App (Tauri + Rust + SQLite)

### Prerequisites on Linux

1. **Node.js** (v20+) and **Rust** (`rustup` / `cargo`).
2. **Tauri CLI**:
   ```bash
   cargo install tauri-cli --version "^2"
   ```
3. **Linux system libraries**:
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

### Development Mode

```bash
npm install
cargo tauri dev
```

### Production Linux Packages (`.deb` & `.AppImage`)

```bash
cargo tauri build --bundles deb,appimage
```

Generated installers will be placed under `src-tauri/target/release/bundle/`.

### Local SQLite Database Location

When running as a native Linux app, all notes, tasks, window geometries, preferences, and completion history are stored offline in:

```text
~/.local/share/smart-sticky-notes/notes.db
```

import React, { useRef, useState } from 'react';
import { Download, RotateCcw, Terminal, Upload } from 'lucide-react';
import { AppDataSnapshot, AppPreferences } from '../types/notes';
import { WEEKDAY_NAMES } from '../utils/theme';
import { downloadBackupJson, isTauriRuntime, parseImportedSnapshot } from '../services/storage';

interface SettingsViewProps {
  preferences: AppPreferences;
  snapshot: AppDataSnapshot;
  onUpdatePreferences: (patch: Partial<AppPreferences>) => void;
  onImportSnapshot: (snapshot: AppDataSnapshot) => void;
  onResetDemoData: () => void;
  onNotify: (message: string) => void;
}

export function SettingsView({
  preferences,
  snapshot,
  onUpdatePreferences,
  onImportSnapshot,
  onResetDemoData,
  onNotify,
}: SettingsViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importError, setImportError] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);

  const handleEnableNotifications = async (checked: boolean) => {
    if (checked && typeof window !== 'undefined' && 'Notification' in window) {
      try {
        if (Notification.permission === 'default') {
          await Notification.requestPermission();
        }
      } catch {
        // Ignore if blocked in sandbox iframe
      }
    }
    onUpdatePreferences({ enableNotifications: checked });
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setImportError('');
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseImportedSnapshot(text);
      onImportSnapshot(parsed);
      onNotify(`Imported ${parsed.notes.length} notes and ${parsed.completions.length} history records.`);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to parse backup file.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div className="max-w-3xl mx-auto px-6 py-7 flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
          Preferences & Linux Integration
        </h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          Configure recurrence schedules, desktop window behavior, and local offline backups.
        </p>
      </div>

      {/* Appearance & Recurrence */}
      <section className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] divide-y divide-[#EEF0F4] dark:divide-[#1E2432]">
        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Application Theme
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Switch between crisp daylight paper and low-glare dark slate.
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0D1017] border border-[#E3E6EC] dark:border-[#242B38]">
            {(['light', 'dark'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => onUpdatePreferences({ theme: mode })}
                className={`px-3 py-1 rounded-md text-xs font-medium capitalize transition-colors whitespace-nowrap ${
                  preferences.theme === mode
                    ? 'bg-white dark:bg-[#222938] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Weekly Checklist Reset Day
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Weekly checklists automatically start a fresh local period at 00:00 on this day.
            </p>
          </div>
          <select
            aria-label="Weekly reset day"
            value={preferences.weeklyResetDay}
            onChange={(e) => onUpdatePreferences({ weeklyResetDay: Number(e.target.value) })}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-[#0E1219] border border-[#D8DCE3] dark:border-[#2A3242] text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          >
            {WEEKDAY_NAMES.map((name, index) => (
              <option key={name} value={index}>
                {name}
              </option>
            ))}
          </select>
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Incomplete Daily Task Reminders
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Display a quiet reminder banner when daily tasks remain pending.
            </p>
          </div>
          <input
            type="checkbox"
            aria-label="Enable incomplete daily task reminders"
            checked={preferences.enableNotifications}
            onChange={(e) => handleEnableNotifications(e.target.checked)}
            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 accent-slate-900 dark:accent-slate-100 cursor-pointer"
          />
        </div>
      </section>

      {/* Linux Desktop & Window Integration */}
      <section className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] divide-y divide-[#EEF0F4] dark:divide-[#1E2432]">
        <div className="px-5 py-3.5 bg-slate-50/70 dark:bg-white/[0.02]">
          <h2 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
            Linux Desktop & Window Management
          </h2>
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Window Compositor Transparency
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Allow subtle translucency on floating sticky notes where supported by GNOME / KDE.
            </p>
          </div>
          <input
            type="checkbox"
            aria-label="Enable window transparency"
            checked={preferences.windowTransparency}
            onChange={(e) => onUpdatePreferences({ windowTransparency: e.target.checked })}
            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 accent-slate-900 dark:accent-slate-100 cursor-pointer"
          />
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Default Always-on-Top for New Notes
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Keep newly created floating sticky notes pinned above other desktop windows.
            </p>
          </div>
          <input
            type="checkbox"
            aria-label="Default always on top"
            checked={preferences.defaultAlwaysOnTop}
            onChange={(e) => onUpdatePreferences({ defaultAlwaysOnTop: e.target.checked })}
            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 accent-slate-900 dark:accent-slate-100 cursor-pointer"
          />
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Start Minimized to System Tray
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Keep the main dashboard tucked into the Linux status notifier tray on launch.
            </p>
          </div>
          <input
            type="checkbox"
            aria-label="Start minimized to tray"
            checked={preferences.startMinimized}
            onChange={(e) => onUpdatePreferences({ startMinimized: e.target.checked })}
            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 accent-slate-900 dark:accent-slate-100 cursor-pointer"
          />
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Launch at Desktop Login
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Write an XDG autostart entry (~/.config/autostart) when running the native Linux build.
            </p>
          </div>
          <input
            type="checkbox"
            aria-label="Launch at login"
            checked={preferences.launchAtLogin}
            onChange={(e) => onUpdatePreferences({ launchAtLogin: e.target.checked })}
            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 accent-slate-900 dark:accent-slate-100 cursor-pointer"
          />
        </div>

        <div className="p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-slate-900 dark:text-slate-100">
              Display Server Window Strategy
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Handles X11 absolute placement vs. Wayland compositor-managed positioning gracefully.
            </p>
          </div>
          <select
            aria-label="Display server strategy"
            value={preferences.displayServer}
            onChange={(e) =>
              onUpdatePreferences({
                displayServer: e.target.value as AppPreferences['displayServer'],
              })
            }
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-[#0E1219] border border-[#D8DCE3] dark:border-[#2A3242] text-slate-800 dark:text-slate-100 focus:outline-none"
          >
            <option value="auto">Auto-detect ($XDG_SESSION_TYPE)</option>
            <option value="wayland">Wayland (GNOME / KDE Plasma)</option>
            <option value="x11">X11 (Absolute Coordinates)</option>
          </select>
        </div>
      </section>

      {/* Keyboard Shortcuts */}
      <section className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] p-5 flex flex-col gap-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          Keyboard Shortcuts
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          {[
            { label: 'New Sticky Note', keys: 'Alt + N' },
            { label: 'New Recurring Checklist', keys: 'Alt + C' },
            { label: 'Search Notes & Tasks', keys: 'Ctrl + K' },
            { label: 'Switch to Floating Desktop', keys: 'Alt + D' },
          ].map((item) => (
            <div
              key={item.label}
              className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-50 dark:bg-white/[0.03] border border-[#EEF0F4] dark:border-[#1E2432]"
            >
              <span className="text-slate-600 dark:text-slate-300">{item.label}</span>
              <kbd className="font-mono text-[11px] font-medium text-slate-800 dark:text-slate-200">
                {item.keys}
              </kbd>
            </div>
          ))}
        </div>
      </section>

      {/* Local SQLite / JSON Backup & Portability */}
      <section className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Offline Data & Backups
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {isTauriRuntime()
                ? 'Stored locally in SQLite (~/.local/share/smart-sticky-notes/notes.db).'
                : 'Persisted offline locally with the same relational schema as the included Rust SQLite backend.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                downloadBackupJson(snapshot);
                onNotify('Exported application backup JSON.');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export JSON</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-[#D8DCE3] dark:border-[#2A3242] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import JSON</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={handleFileChange}
              className="hidden"
            />
          </div>
        </div>

        {importError && <p className="text-xs text-rose-600 dark:text-rose-400">{importError}</p>}

        <div className="pt-3 border-t border-[#EEF0F4] dark:divide-[#1E2432] dark:border-[#1E2432] flex items-center justify-between gap-3">
          <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {snapshot.notes.length} notes · {snapshot.tasks.length} tasks · {snapshot.completions.length} completion records
          </div>
          {confirmReset ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="px-2.5 py-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  onResetDemoData();
                  setConfirmReset(false);
                }}
                className="px-3 py-1 rounded-md text-xs font-medium bg-rose-600 text-white hover:bg-rose-700 transition-colors"
              >
                Confirm Reset
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 text-xs text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Restore sample data</span>
            </button>
          )}
        </div>
      </section>

      {/* Native Linux Tauri Build Reference */}
      <section className="rounded-xl border border-[#E3E6EC] dark:border-[#232A38] bg-white dark:bg-[#141821] p-5 flex flex-col gap-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
          <Terminal className="w-4 h-4 text-slate-500" />
          <span>Native Linux Tauri Package</span>
        </div>
        <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          The repository includes a complete Rust &amp; SQLite Tauri backend in{' '}
          <code className="font-mono text-slate-700 dark:text-slate-300">src-tauri/</code>{' '}
          with multi-window floating sticky notes, X11/Wayland detection, system tray integration,
          global shortcuts, and local SQLite migrations. Build a native AppImage or .deb on Linux with:
        </p>
        <pre className="px-3.5 py-2.5 rounded-lg bg-slate-950 text-slate-200 text-xs font-mono overflow-x-auto">
          cargo tauri build --bundles deb,appimage
        </pre>
      </section>
    </div>
  );
}

import {
  Archive,
  Calendar,
  CalendarDays,
  Clock,
  Eye,
  LayoutDashboard,
  Layers,
  Moon,
  Repeat,
  Settings,
  StickyNote as StickyNoteIcon,
  Sun,
} from 'lucide-react';
import { ActiveView, StickyNote } from '../types/notes';

interface SidebarProps {
  activeView: ActiveView;
  onSelectView: (view: ActiveView) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  counts: {
    dailyDone: number;
    dailyTotal: number;
    weeklyDone: number;
    weeklyTotal: number;
    monthlyDone: number;
    monthlyTotal: number;
    floatingCount: number;
    archivedCount: number;
  };
  hiddenNotes: StickyNote[];
  onRestoreHiddenNote: (noteId: string) => void;
}

export function Sidebar({
  activeView,
  onSelectView,
  theme,
  onToggleTheme,
  counts,
  hiddenNotes,
  onRestoreHiddenNote,
}: SidebarProps) {
  const navPrimary: {
    id: ActiveView;
    label: string;
    icon: typeof LayoutDashboard;
    meta?: string;
  }[] = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    {
      id: 'desktop',
      label: 'Floating Desktop',
      icon: Layers,
      meta: String(counts.floatingCount),
    },
  ];

  const navChecklists: {
    id: ActiveView;
    label: string;
    icon: typeof Sun;
    meta: string;
  }[] = [
    {
      id: 'daily',
      label: 'Daily',
      icon: Sun,
      meta: `${counts.dailyDone}/${counts.dailyTotal}`,
    },
    {
      id: 'weekly',
      label: 'Weekly',
      icon: Calendar,
      meta: `${counts.weeklyDone}/${counts.weeklyTotal}`,
    },
    {
      id: 'monthly',
      label: 'Monthly',
      icon: CalendarDays,
      meta: `${counts.monthlyDone}/${counts.monthlyTotal}`,
    },
  ];

  const navLibrary: {
    id: ActiveView;
    label: string;
    icon: typeof Clock;
    meta?: string;
  }[] = [
    { id: 'history', label: 'History', icon: Clock },
    {
      id: 'archive',
      label: 'Archive',
      icon: Archive,
      meta: counts.archivedCount > 0 ? String(counts.archivedCount) : undefined,
    },
    { id: 'settings', label: 'Preferences', icon: Settings },
  ];

  const renderItem = (item: {
    id: ActiveView;
    label: string;
    icon: typeof LayoutDashboard;
    meta?: string;
  }) => {
    const Icon = item.icon;
    const isActive = activeView === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelectView(item.id)}
        className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-[13.5px] font-medium transition-colors duration-150 whitespace-nowrap ${
          isActive
            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/60 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
        }`}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <Icon className="w-4 h-4 shrink-0 opacity-85" />
          <span className="truncate">{item.label}</span>
        </span>
        {item.meta !== undefined && (
          <span
            className={`text-xs font-mono tabular-nums shrink-0 ${
              isActive
                ? 'text-slate-300 dark:text-slate-600'
                : 'text-slate-400 dark:text-slate-500'
            }`}
          >
            {item.meta}
          </span>
        )}
      </button>
    );
  };

  return (
    <aside className="w-[248px] shrink-0 h-full flex flex-col justify-between bg-[#F1F3F6] dark:bg-[#11151D] border-r border-[#E3E6EC] dark:border-[#1E2430] select-none">
      <div className="p-4 flex flex-col gap-6 overflow-y-auto note-scroll">
        {/* Brand */}
        <div className="flex items-center gap-2.5 px-2 pt-1">
          <div className="w-7 h-7 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 flex items-center justify-center shrink-0">
            <StickyNoteIcon className="w-4 h-4" />
          </div>
          <span className="font-semibold text-[15px] tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
            Smart Sticky Notes
          </span>
        </div>

        {/* Workspace Navigation */}
        <nav aria-label="Workspace" className="flex flex-col gap-1">
          {navPrimary.map(renderItem)}
        </nav>

        {/* Recurring Checklists */}
        <div className="flex flex-col gap-1">
          <div className="px-3 pb-1 flex items-center gap-1.5 text-[12px] font-medium text-slate-400 dark:text-slate-500">
            <Repeat className="w-3.5 h-3.5" />
            <span>Recurring Checklists</span>
          </div>
          {navChecklists.map(renderItem)}
        </div>

        {/* Records & System */}
        <div className="flex flex-col gap-1">
          <div className="px-3 pb-1 text-[12px] font-medium text-slate-400 dark:text-slate-500">
            Library & System
          </div>
          {navLibrary.map(renderItem)}
        </div>

        {/* System Tray: Hidden Floating Notes */}
        {hiddenNotes.length > 0 && (
          <div className="pt-2 border-t border-[#E3E6EC] dark:border-[#1E2430] flex flex-col gap-1.5">
            <div className="px-3 text-[12px] font-medium text-slate-400 dark:text-slate-500">
              Hidden in Tray ({hiddenNotes.length})
            </div>
            {hiddenNotes.map((note) => (
              <button
                key={note.id}
                type="button"
                onClick={() => onRestoreHiddenNote(note.id)}
                className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors text-left"
                title="Restore note to floating desktop"
              >
                <span className="truncate">{note.title}</span>
                <Eye className="w-3.5 h-3.5 shrink-0 text-slate-400" />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Theme Toggle & Quick Shortcut */}
      <div className="p-4 border-t border-[#E3E6EC] dark:border-[#1E2430] flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onToggleTheme}
          className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          aria-label="Toggle color theme"
        >
          {theme === 'dark' ? (
            <>
              <Sun className="w-3.5 h-3.5" />
              <span>Light theme</span>
            </>
          ) : (
            <>
              <Moon className="w-3.5 h-3.5" />
              <span>Dark theme</span>
            </>
          )}
        </button>
        <span className="text-[11px] font-mono text-slate-400 dark:text-slate-500 whitespace-nowrap">
          Alt+N
        </span>
      </div>
    </aside>
  );
}

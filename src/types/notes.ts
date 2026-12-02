export type NoteKind = 'text' | 'checklist';

export type RecurrenceType = 'daily' | 'weekly' | 'monthly';

export type NoteColor = 'paper' | 'butter' | 'sage' | 'sky' | 'rose' | 'lavender';

export type ChecklistIcon =
  | 'check-square'
  | 'sun'
  | 'calendar'
  | 'repeat'
  | 'target'
  | 'book'
  | 'heart'
  | 'code'
  | 'home'
  | 'briefcase';

export interface NoteWindowGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  isFloating: boolean;
  isMinimized: boolean;
  isHidden: boolean;
  alwaysOnTop: boolean;
  opacity: number; // 0.72 to 1.0 for Linux compositor transparency
}

export interface TaskItem {
  id: string;
  noteId: string;
  title: string;
  details: string;
  position: number;
  createdAt: string;
  archived?: boolean;
}

export interface StickyNote {
  id: string;
  title: string;
  kind: NoteKind;
  content: string; // Used for plain-text notes (or brief subtitle for checklists)
  recurrence: RecurrenceType | null; // Required when kind === 'checklist'
  color: NoteColor;
  icon: ChecklistIcon;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  geometry: NoteWindowGeometry;
}

export interface CompletionRecord {
  id: string;
  taskId: string;
  noteId: string;
  recurrence: RecurrenceType;
  periodKey: string; // e.g., "daily:2026-12-01", "weekly:2026-11-30", "monthly:2026-12"
  taskTitleSnapshot: string;
  completedAt: string;
}

export interface AppPreferences {
  theme: 'light' | 'dark';
  weeklyResetDay: number; // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  startMinimized: boolean;
  launchAtLogin: boolean;
  enableNotifications: boolean;
  defaultAlwaysOnTop: boolean;
  defaultNoteOpacity: number;
  windowTransparency: boolean;
  displayServer: 'auto' | 'wayland' | 'x11';
  globalNewNoteShortcut: string;
}

export interface AppDataSnapshot {
  version: number;
  exportedAt: string;
  notes: StickyNote[];
  tasks: TaskItem[];
  completions: CompletionRecord[];
  preferences: AppPreferences;
}

export type ActiveView =
  | 'overview'
  | 'desktop'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'history'
  | 'archive'
  | 'settings';

export interface PeriodDescriptor {
  periodKey: string;
  recurrence: RecurrenceType;
  label: string;
  shortLabel: string;
  startDate: string; // YYYY-MM-DD local
  endDate: string; // YYYY-MM-DD local
  isCurrent: boolean;
}

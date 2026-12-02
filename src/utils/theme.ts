import { ChecklistIcon, NoteColor } from '../types/notes';

export interface NoteColorTokens {
  id: NoteColor;
  label: string;
  swatch: string;
  surface: string;
  headerBg: string;
  border: string;
  progressTrack: string;
  progressFill: string;
  accentText: string;
}

export const NOTE_COLORS: Record<NoteColor, NoteColorTokens> = {
  paper: {
    id: 'paper',
    label: 'Paper',
    swatch: '#E5E7EB',
    surface: 'bg-white dark:bg-[#171B24]',
    headerBg: 'bg-[#F8F9FB] dark:bg-[#1D222D]',
    border: 'border-[#E3E6EC] dark:border-[#272D3B]',
    progressTrack: 'bg-slate-200/80 dark:bg-slate-700/70',
    progressFill: 'bg-slate-800 dark:bg-slate-200',
    accentText: 'text-slate-700 dark:text-slate-300',
  },
  butter: {
    id: 'butter',
    label: 'Butter',
    swatch: '#FDE68A',
    surface: 'bg-[#FFFDF2] dark:bg-[#232016]',
    headerBg: 'bg-[#FEF8DC] dark:bg-[#2C281A]',
    border: 'border-[#EFE2AE] dark:border-[#3D3620]',
    progressTrack: 'bg-amber-200/70 dark:bg-amber-900/50',
    progressFill: 'bg-amber-600 dark:bg-amber-400',
    accentText: 'text-amber-800 dark:text-amber-300',
  },
  sage: {
    id: 'sage',
    label: 'Sage',
    swatch: '#BBF7D0',
    surface: 'bg-[#F4FAF6] dark:bg-[#14221C]',
    headerBg: 'bg-[#E9F5EE] dark:bg-[#1A2D24]',
    border: 'border-[#CBE5D6] dark:border-[#243D31]',
    progressTrack: 'bg-emerald-200/70 dark:bg-emerald-900/50',
    progressFill: 'bg-emerald-600 dark:bg-emerald-400',
    accentText: 'text-emerald-800 dark:text-emerald-300',
  },
  sky: {
    id: 'sky',
    label: 'Sky',
    swatch: '#BFDBFE',
    surface: 'bg-[#F3F8FE] dark:bg-[#131D2B]',
    headerBg: 'bg-[#E8F1FD] dark:bg-[#192638]',
    border: 'border-[#C9DDF8] dark:border-[#243752]',
    progressTrack: 'bg-blue-200/70 dark:bg-blue-900/50',
    progressFill: 'bg-blue-600 dark:bg-blue-400',
    accentText: 'text-blue-800 dark:text-blue-300',
  },
  rose: {
    id: 'rose',
    label: 'Blush',
    swatch: '#FECDD3',
    surface: 'bg-[#FDF5F6] dark:bg-[#25171C]',
    headerBg: 'bg-[#FAEAED] dark:bg-[#301E25]',
    border: 'border-[#F2CDD4] dark:border-[#452A34]',
    progressTrack: 'bg-rose-200/70 dark:bg-rose-900/50',
    progressFill: 'bg-rose-600 dark:bg-rose-400',
    accentText: 'text-rose-800 dark:text-rose-300',
  },
  lavender: {
    id: 'lavender',
    label: 'Mist',
    swatch: '#DDD6FE',
    surface: 'bg-[#F7F5FD] dark:bg-[#1C1829]',
    headerBg: 'bg-[#EFEBFB] dark:bg-[#251F36]',
    border: 'border-[#DAD1F4] dark:border-[#342C4C]',
    progressTrack: 'bg-violet-200/70 dark:bg-violet-900/50',
    progressFill: 'bg-violet-600 dark:bg-violet-400',
    accentText: 'text-violet-800 dark:text-violet-300',
  },
};

export const NOTE_COLOR_LIST: NoteColor[] = ['paper', 'butter', 'sage', 'sky', 'rose', 'lavender'];

export const CHECKLIST_ICONS: { id: ChecklistIcon; label: string }[] = [
  { id: 'check-square', label: 'Checklist' },
  { id: 'sun', label: 'Morning' },
  { id: 'calendar', label: 'Schedule' },
  { id: 'repeat', label: 'Routine' },
  { id: 'target', label: 'Focus' },
  { id: 'code', label: 'Dev' },
  { id: 'book', label: 'Study' },
  { id: 'heart', label: 'Health' },
  { id: 'home', label: 'Home' },
  { id: 'briefcase', label: 'Work' },
];

export const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

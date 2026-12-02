import {
  BookOpen,
  Briefcase,
  Calendar,
  CheckSquare,
  Code2,
  Heart,
  Home,
  Repeat,
  Sun,
  Target,
} from 'lucide-react';
import { ChecklistIcon } from '../types/notes';

interface NoteIconProps {
  icon: ChecklistIcon;
  className?: string;
}

export function NoteIcon({ icon, className = 'w-4 h-4' }: NoteIconProps) {
  switch (icon) {
    case 'sun':
      return <Sun className={className} />;
    case 'calendar':
      return <Calendar className={className} />;
    case 'repeat':
      return <Repeat className={className} />;
    case 'target':
      return <Target className={className} />;
    case 'book':
      return <BookOpen className={className} />;
    case 'heart':
      return <Heart className={className} />;
    case 'code':
      return <Code2 className={className} />;
    case 'home':
      return <Home className={className} />;
    case 'briefcase':
      return <Briefcase className={className} />;
    case 'check-square':
    default:
      return <CheckSquare className={className} />;
  }
}

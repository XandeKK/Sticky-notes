interface ProgressRingProps {
  completed: number;
  total: number;
  size?: number;
  strokeWidth?: number;
  strokeClassName?: string;
  trackClassName?: string;
  showPercent?: boolean;
}

export function ProgressRing({
  completed,
  total,
  size = 44,
  strokeWidth = 3.5,
  strokeClassName = 'stroke-blue-600 dark:stroke-blue-400',
  trackClassName = 'stroke-slate-200 dark:stroke-slate-800',
  showPercent = true,
}: ProgressRingProps) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (pct / 100) * circumference;

  return (
    <div
      className="relative inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
      aria-label={`${completed} of ${total} tasks completed (${pct}%)`}
    >
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          className={trackClassName}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          className={`${strokeClassName} transition-[stroke-dashoffset] duration-200 ease-out`}
        />
      </svg>
      {showPercent && (
        <span className="absolute text-[11px] font-medium font-mono tabular-nums text-slate-700 dark:text-slate-200">
          {pct}%
        </span>
      )}
    </div>
  );
}

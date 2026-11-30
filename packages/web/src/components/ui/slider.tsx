import { cn } from "@/lib/utils";

export interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  "aria-label"?: string;
  onChange: (value: number) => void;
  className?: string;
}

export function Slider({
  value,
  min = 0,
  max = 1,
  step = 0.05,
  disabled,
  "aria-label": ariaLabel,
  onChange,
  className,
}: SliderProps) {
  const ratio = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  return (
    <div className={cn("relative flex h-6 items-center", className)}>
      <div className="relative h-1 w-full rounded-full bg-fill-strong">
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-foreground transition-[width] duration-75"
          style={{ width: `${ratio * 100}%` }}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-border-strong bg-surface-control"
          style={{ left: `${ratio * 100}%` }}
        />
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(Number(e.target.value))}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
    </div>
  );
}

import { cn } from "@/lib/utils";

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
  className?: string;
}

export function Switch({ checked, onCheckedChange, disabled, "aria-label": ariaLabel, className }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(event) => {
        if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
          event.currentTarget.firstElementChild?.animate?.([{ scale: "1" }, { scale: "1.32 .86" }, { scale: "1" }], { duration: 300 });
        }
        onCheckedChange(!checked);
      }}
      className={cn(
        "fluid-switch inline-flex h-6 w-10 shrink-0 items-center rounded-full p-1 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer",
        checked ? "bg-foreground" : "bg-fill-strong",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none block size-4 rounded-full bg-surface-control",
          checked ? "translate-x-4" : "translate-x-0",
        )}
      />
    </button>
  );
}

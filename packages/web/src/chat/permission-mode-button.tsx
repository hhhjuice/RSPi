import type { PermissionMode } from "@rspi/protocol";
import { useEffect, useRef, useState } from "react";
import { Check, Shield, ShieldOff } from "@/components/icons";
import { cn } from "@/lib/utils";

export interface PermissionModeButtonProps {
  mode: PermissionMode;
  disabled?: boolean;
  onChange: (mode: PermissionMode) => Promise<boolean> | boolean;
}

const OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  label: string;
  icon: typeof Shield;
}> = [
  { mode: "default", label: "默认权限", icon: Shield },
  { mode: "yolo", label: "YOLO 权限", icon: ShieldOff },
];

export function PermissionModeButton({ mode, disabled, onChange }: PermissionModeButtonProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointer = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const isYolo = mode === "yolo";
  const ActiveIcon = isYolo ? ShieldOff : Shield;

  async function selectMode(next: PermissionMode) {
    setOpen(false);
    if (next === mode || busy) return;
    setBusy(true);
    try {
      await onChange(next);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        disabled={disabled || busy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="权限模式"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
          isYolo ? "text-primary" : "text-muted-foreground hover:text-foreground",
          open && "bg-fill",
        )}
      >
        <ActiveIcon />
        <span>{isYolo ? "YOLO 权限" : "默认权限"}</span>
      </button>

      {open && (
        <div
          role="menu"
          aria-label="权限模式选择"
          data-glass=""
          className="glass-strong animate-popover-in absolute bottom-full right-0 z-40 mb-2 w-48 rounded-2xl p-2"
        >
          {OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const selected = opt.mode === mode;
            return (
              <button
                key={opt.mode}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => void selectMode(opt.mode)}
                className="flex h-10 w-full items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer"
              >
                <Icon className="text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                {selected && <Check className="text-primary" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

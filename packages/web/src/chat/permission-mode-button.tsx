import type { PermissionMode } from "@rspi/protocol";
import { useEffect, useRef, useState } from "react";
import { Check, Shield, ShieldOff } from "@/components/icons";
import { usePopoverPresence } from "@/hooks/use-popover-presence";
import { cn } from "@/lib/utils";

export interface PermissionModeButtonProps { mode: PermissionMode; disabled?: boolean; onChange: (mode: PermissionMode) => Promise<boolean> | boolean; }

const OPTIONS: ReadonlyArray<{ mode: PermissionMode; label: string; icon: typeof Shield }> = [
  { mode: "default", label: "默认权限", icon: Shield },
  { mode: "yolo", label: "YOLO 权限", icon: ShieldOff },
];

export function PermissionModeButton({ mode, disabled, onChange }: PermissionModeButtonProps) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  const isYolo = mode === "yolo", ActiveIcon = isYolo ? ShieldOff : Shield;
  const pick = async (next: PermissionMode) => {
    setOpen(false);
    if (next === mode || busy) return;
    setBusy(true);
    try { await onChange(next); } finally { setBusy(false); }
  };

  const menu = usePopoverPresence(open);
  return (
    <div ref={ref} className="permission-choice relative">
      <button type="button" disabled={disabled || busy} aria-haspopup="menu" aria-expanded={open} aria-label="权限模式"
        onClick={() => setOpen((o) => !o)}
        className={cn("inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-strong cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
          isYolo ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground", open && "bg-fill")}>
        <ActiveIcon /><span>{isYolo ? "YOLO 权限" : "默认权限"}</span>
      </button>
      {menu.present && (
        <div {...menu.props} role="menu" aria-label="权限模式选择" className="glass-strong animate-popover-in absolute bottom-full right-0 z-40 mb-2 w-48 rounded-2xl p-2">
          {OPTIONS.map(({ mode: m, label, icon: Icon }) => (
            <button key={m} type="button" role="menuitemradio" aria-checked={m === mode} onClick={() => void pick(m)}
              className="flex h-10 w-full items-center gap-2 rounded-xl px-2 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer">
              <Icon className="text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{label}</span>{m === mode && <Check className="text-foreground" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

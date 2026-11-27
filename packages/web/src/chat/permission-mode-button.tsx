import type { PermissionMode } from "@rspi/protocol";
import { Check, ChevronDown, Shield, ShieldOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface PermissionModeButtonProps {
  mode: PermissionMode;
  disabled?: boolean;
  onChange: (mode: PermissionMode) => Promise<boolean> | boolean;
}

const OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  label: string;
  description: string;
  icon: typeof Shield;
}> = [
  {
    mode: "default",
    label: "默认权限",
    description: "敏感操作与命令执行前弹窗确认",
    icon: Shield,
  },
  {
    mode: "yolo",
    label: "YOLO 权限",
    description: "自动放行工具操作，无需确认",
    icon: ShieldOff,
  },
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
        title={isYolo ? "当前为 YOLO 权限（自动放行工具操作）" : "当前为默认权限（敏感操作需确认）"}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed",
          isYolo
            ? "border-amber-300/80 bg-amber-50/90 text-amber-800 hover:bg-amber-100/80"
            : "border-transparent bg-black/[0.045] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground",
        )}
      >
        <ActiveIcon className={cn("h-3.5 w-3.5 shrink-0", isYolo ? "text-amber-600" : "text-primary/80")} />
        <span>{isYolo ? "YOLO 权限" : "默认权限"}</span>
        <ChevronDown className={cn("h-3 w-3 shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="权限模式选择"
          className="animate-popover-in absolute bottom-full right-0 z-40 mb-2 w-[240px] overflow-hidden rounded-2xl border border-black/[0.09] bg-white/[0.97] p-1.5 backdrop-blur-xl shadow-popover"
        >
          <div className="px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
            本对话执行权限
          </div>
          {OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const selected = opt.mode === mode;
            const yoloOpt = opt.mode === "yolo";
            return (
              <button
                key={opt.mode}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => void selectMode(opt.mode)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                  selected
                    ? yoloOpt
                      ? "bg-amber-50/90 text-amber-950"
                      : "bg-accent text-foreground"
                    : "text-foreground hover:bg-black/[0.045]",
                )}
              >
                <div
                  className={cn(
                    "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
                    yoloOpt
                      ? "bg-amber-100 text-amber-700"
                      : "bg-black/[0.05] text-primary",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <span>{opt.label}</span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                    {opt.description}
                  </p>
                </div>
                <span className="mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center text-primary">
                  {selected && <Check className="h-3.5 w-3.5" />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

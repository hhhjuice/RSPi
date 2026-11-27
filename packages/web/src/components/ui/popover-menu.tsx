import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export interface PopoverMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  destructive?: boolean;
  onSelect: () => void;
}

export interface PopoverMenuProps {
  open: boolean;
  onClose: () => void;
  items: PopoverMenuItem[];
  align?: "left" | "right";
  className?: string;
}

export function PopoverMenu({
  open,
  onClose,
  items,
  align = "right",
  className,
}: PopoverMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointer = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      ref={ref}
      role="menu"
      className={cn(
        "glass-surface animate-popover-in absolute top-full z-40 mt-1 min-w-[140px] rounded-xl border border-black/[0.08] p-1 shadow-popover",
        align === "right" ? "right-0" : "left-0",
        className,
      )}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
            item.onSelect();
          }}
          className={cn(
            "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium transition-colors cursor-pointer",
            item.destructive
              ? "text-destructive hover:bg-red-500/10"
              : "text-foreground hover:bg-black/[0.05]",
          )}
        >
          {item.icon && <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center opacity-80">{item.icon}</span>}
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
}

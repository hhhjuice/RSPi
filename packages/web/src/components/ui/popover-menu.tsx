import { type ReactNode, useEffect, useRef } from "react";
import { usePopoverPresence } from "@/hooks/use-popover-presence";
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

export function PopoverMenu({ open, onClose, items, align = "right", className }: PopoverMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose]);

  const menu = usePopoverPresence(open);
  if (!menu.present) return null;
  return (
    <div
      {...menu.props}
      ref={ref}
      role="menu"
      className={cn(
        "glass-strong animate-popover-in absolute top-full z-40 mt-1 min-w-[176px] rounded-2xl p-2",
        align === "right" ? "right-0" : "left-0",
        className,
      )}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          onClick={(e) => { e.stopPropagation(); onClose(); item.onSelect(); }}
          className={cn(
            "flex h-10 w-full items-center gap-2 rounded-xl px-2 text-left text-sm transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer",
            item.destructive ? "text-destructive" : "text-foreground",
          )}
        >
          {item.icon && <span className={cn("flex shrink-0", !item.destructive && "text-muted-foreground")}>{item.icon}</span>}
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
}

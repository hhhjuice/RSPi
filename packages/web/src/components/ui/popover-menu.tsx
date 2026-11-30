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
      data-glass=""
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
          onClick={(e) => {
            e.stopPropagation();
            onClose();
            item.onSelect();
          }}
          className={cn(
            "flex h-10 w-full items-center gap-2 rounded-xl px-2 text-left text-sm transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer",
            item.destructive ? "text-destructive" : "text-foreground",
          )}
        >
          {item.icon && (
            <span className={cn("flex shrink-0", !item.destructive && "text-muted-foreground")}>
              {item.icon}
            </span>
          )}
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </div>
  );
}

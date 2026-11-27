import { useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface ResizeHandleProps {
  /** Which side of the panel is being dragged: "right" means dragging right increases width; "left" means dragging left increases width. */
  direction: "left" | "right";
  label: string;
  currentWidth: number;
  onResize: (width: number) => void;
  onReset: () => void;
  step?: number;
}

export function ResizeHandle({
  direction,
  label,
  currentWidth,
  onResize,
  onReset,
  step = 24,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const startRef = useRef<{ x: number; width: number } | null>(null);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={currentWidth}
      tabIndex={0}
      title="拖动调节宽度，双击恢复默认"
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          onResize(currentWidth + (direction === "left" ? step : -step));
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          onResize(currentWidth + (direction === "left" ? -step : step));
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onReset();
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        startRef.current = { x: event.clientX, width: currentWidth };
        setDragging(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      }}
      onPointerMove={(event) => {
        if (!startRef.current) return;
        const delta = event.clientX - startRef.current.x;
        const next = direction === "right" ? startRef.current.width + delta : startRef.current.width - delta;
        onResize(next);
      }}
      onPointerUp={(event) => {
        if (!startRef.current) return;
        startRef.current = null;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }
        setDragging(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }}
      onPointerCancel={() => {
        startRef.current = null;
        setDragging(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }}
      className="group relative z-20 w-0 shrink-0 select-none focus:outline-none"
    >
      <div
        className={cn(
          "absolute inset-y-0 -left-[4px] w-[9px] cursor-col-resize",
          "after:absolute after:inset-y-0 after:left-[4px] after:w-[1px] after:transition-all after:duration-150",
          dragging
            ? "after:w-[2px] after:left-[3.5px] after:bg-primary/65"
            : "after:bg-border group-hover:after:w-[2px] group-hover:after:left-[3.5px] group-hover:after:bg-primary/45 group-focus-visible:after:w-[2px] group-focus-visible:after:bg-primary",
        )}
      />
    </div>
  );
}

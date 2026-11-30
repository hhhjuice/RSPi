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

/** 两块玻璃面板之间 12px 的透明水面缝隙即拖拽条；悬停、聚焦或拖动时中间显示 2px 强调色细线。 */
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

  const endDrag = () => {
    startRef.current = null;
    setDragging(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={currentWidth}
      tabIndex={0}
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
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }
        endDrag();
      }}
      onPointerCancel={endDrag}
      className="group relative z-20 flex w-3 shrink-0 cursor-col-resize select-none justify-center focus:outline-none"
    >
      <div
        className={cn(
          "my-6 border-l-2 border-primary transition-opacity duration-150",
          dragging ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
        )}
      />
    </div>
  );
}

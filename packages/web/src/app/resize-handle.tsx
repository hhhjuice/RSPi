import { useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface ResizeHandleProps {
  direction: "left" | "right"; label: string; currentWidth: number;
  onResize: (width: number) => void; onReset: () => void; step?: number;
}

export function ResizeHandle({ direction, label, currentWidth, onResize, onReset, step = 24 }: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const startRef = useRef<{ x: number; width: number } | null>(null);
  const endDrag = () => { startRef.current = null; setDragging(false); document.body.style.cursor = ""; document.body.style.userSelect = ""; };

  return (
    <div role="separator" aria-orientation="vertical" aria-label={label} aria-valuenow={currentWidth} tabIndex={0} onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") { e.preventDefault(); onResize(currentWidth + (direction === "left" ? step : -step)); }
        else if (e.key === "ArrowRight") { e.preventDefault(); onResize(currentWidth + (direction === "left" ? -step : step)); }
        else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onReset(); }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId);
        startRef.current = { x: e.clientX, width: currentWidth };
        setDragging(true); document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
      }}
      onPointerMove={(e) => {
        if (!startRef.current) return;
        const d = e.clientX - startRef.current.x;
        onResize(direction === "right" ? startRef.current.width + d : startRef.current.width - d);
      }}
      onPointerUp={(e) => {
        if (!startRef.current) return;
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture?.(e.pointerId);
        endDrag();
      }}
      onPointerCancel={endDrag}
      className="group relative z-20 flex w-3 shrink-0 cursor-col-resize select-none justify-center focus:outline-none"
    >
      <div className={cn("my-6 border-l-2 border-primary transition-opacity duration-150", dragging ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100")} />
    </div>
  );
}

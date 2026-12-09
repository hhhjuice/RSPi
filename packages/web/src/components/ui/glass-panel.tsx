import type { HTMLAttributes, Ref } from "react";
import { cn } from "@/lib/utils";

export type GlassElementTag = "div" | "main" | "aside" | "section" | "header" | "nav";

export interface GlassPanelProps extends HTMLAttributes<HTMLElement> {
  as?: GlassElementTag;
  strength?: "default" | "strong" | "none";
  ref?: Ref<HTMLElement>;
}

export function GlassPanel({ as: Tag = "div", strength = "default", className, ref, ...props }: GlassPanelProps) {
  return (
    <Tag
      ref={ref as never}
      className={cn(strength !== "none" && (strength === "strong" ? "glass-strong" : "glass"), className)}
      {...props}
    />
  );
}

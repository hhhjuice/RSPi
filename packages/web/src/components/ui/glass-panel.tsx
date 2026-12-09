import type { HTMLAttributes, Ref } from "react";
import { cn } from "@/lib/utils";

export type GlassElementTag = "div" | "main" | "aside" | "section" | "header" | "nav";

export interface GlassPanelProps extends HTMLAttributes<HTMLElement> {
  as?: GlassElementTag;
  strength?: "default" | "strong" | "none";
  ref?: Ref<HTMLElement>;
}

/**
 * 磨砂水晶面板容器：注入 .glass / .glass-strong 材质层。
 */
export function GlassPanel({
  as = "div",
  strength = "default",
  className,
  ref,
  children,
  ...props
}: GlassPanelProps) {
  const hasGlass = strength !== "none";
  const Tag = as;
  return (
    <Tag
      ref={ref as never}
      className={cn(hasGlass && (strength === "strong" ? "glass-strong" : "glass"), className)}
      {...props}
    >
      {children}
    </Tag>
  );
}

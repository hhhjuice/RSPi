import { type HTMLAttributes, type Ref, useImperativeHandle, useRef } from "react";
import { cn } from "@/lib/utils";
import { useSpecularEdge } from "./use-specular-edge";

export type GlassElementTag = "div" | "main" | "aside" | "section" | "header" | "nav";

export interface GlassPanelProps extends HTMLAttributes<HTMLElement> {
  as?: GlassElementTag;
  strength?: "default" | "strong" | "none";
  specular?: boolean;
  ref?: Ref<HTMLElement>;
}

/**
 * 磨砂水晶面板容器：
 * - 自动标注 data-glass，阻断指针穿透到背景涟漪；
 * - 注入 .glass / .glass-strong 材质与边缘镜面反光。
 */
export function GlassPanel({
  as = "div",
  strength = "default",
  specular = true,
  className,
  ref,
  children,
  ...props
}: GlassPanelProps) {
  const innerRef = useRef<HTMLElement | null>(null);
  useImperativeHandle(ref, () => innerRef.current as HTMLElement);
  const hasGlass = strength !== "none";
  useSpecularEdge(innerRef, hasGlass && specular);

  const Tag = as;
  return (
    <Tag
      ref={innerRef as never}
      data-glass={hasGlass ? "" : undefined}
      className={cn(hasGlass && (strength === "strong" ? "glass-strong" : "glass"), className)}
      {...props}
    >
      {children}
    </Tag>
  );
}

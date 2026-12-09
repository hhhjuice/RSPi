import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/**
 * 徽标：默认不带底框，仅以字色区分。
 * - secondary：次要灰字（默认）
 * - default：强调色字，仅用于关键状态或计数
 * - success：低饱和成功态字，仅用于"已完成/成功"状态
 * - outline：浅灰底的小标签（如可移除的命令/附件标签）
 */
const badgeVariants = cva("inline-flex items-center gap-1 text-sm leading-6 whitespace-nowrap", {
  variants: {
    variant: {
      default: "font-medium text-primary",
      secondary: "text-muted-foreground",
      success: "font-medium text-success",
      outline: "rounded-lg bg-fill px-2 text-foreground",
    },
  },
  defaultVariants: {
    variant: "secondary",
  },
});

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

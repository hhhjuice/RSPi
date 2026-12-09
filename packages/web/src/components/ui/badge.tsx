import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

const badgeVariants = cva("inline-flex items-center gap-1 text-sm leading-6 whitespace-nowrap", {
  variants: {
    variant: {
      default: "font-medium text-primary",
      secondary: "text-muted-foreground",
      success: "font-medium text-success",
      outline: "rounded-lg bg-fill px-2 text-foreground",
    },
  },
  defaultVariants: { variant: "secondary" },
});

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

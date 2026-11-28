import type { InputHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "flex h-10 w-full rounded-xl border border-transparent bg-fill px-4 text-sm text-foreground placeholder:text-placeholder transition-colors focus-visible:outline-none focus-visible:border-border-strong focus-visible:bg-surface disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

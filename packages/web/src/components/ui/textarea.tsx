import type { TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "flex min-h-24 w-full rounded-2xl border border-transparent bg-fill px-4 py-3 text-sm leading-relaxed text-foreground placeholder:text-placeholder transition-colors focus-visible:outline-none focus-visible:border-border-strong focus-visible:bg-surface disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

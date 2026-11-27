import { AlertCircle, AlertTriangle, CheckCircle2, X } from "lucide-react";
import { useEffect } from "react";
import { cn } from "@/lib/utils";
import { useUiRequestStore } from "@/stores/ui-request-store";

const AUTO_DISMISS_MS = 4500;

export function ToastHost() {
  const notifications = useUiRequestStore((s) => s.notifications);
  const dismissNotification = useUiRequestStore((s) => s.dismissNotification);

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const item of notifications) {
      if (item.level === "info") {
        const elapsed = Date.now() - item.createdAt;
        const delay = Math.max(0, AUTO_DISMISS_MS - elapsed);
        timers.push(setTimeout(() => dismissNotification(item.id), delay));
      }
    }
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [notifications, dismissNotification]);

  if (notifications.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-5 right-5 z-50 flex w-[340px] max-w-[calc(100vw-2.5rem)] flex-col gap-2"
    >
      {notifications.slice(-4).map((item) => (
        <div
          key={item.id}
          className={cn(
            "glass-surface animate-popover-in pointer-events-auto flex items-start gap-2.5 rounded-2xl border px-3.5 py-2.5 text-[12.5px] shadow-popover",
            item.level === "error"
              ? "border-red-200/90 text-red-900"
              : item.level === "warning"
                ? "border-amber-200/90 text-amber-950"
                : "border-black/[0.08] text-foreground",
          )}
        >
          {item.level === "error" ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
          ) : item.level === "warning" ? (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          )}
          <span className="min-w-0 flex-1 break-words leading-relaxed">{item.message}</span>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => dismissNotification(item.id)}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/[0.06] hover:text-foreground cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

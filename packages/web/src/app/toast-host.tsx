import { useEffect } from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, X } from "@/components/icons";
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
      className="pointer-events-none fixed bottom-6 right-6 z-50 flex w-[360px] max-w-[calc(100vw-48px)] flex-col gap-3"
    >
      {notifications.slice(-4).map((item) => (
        <div
          key={item.id}
          data-glass=""
          className="glass-strong group animate-popover-in pointer-events-auto flex items-start gap-3 rounded-2xl px-4 py-3 text-sm text-foreground"
        >
          {item.level === "error" ? (
            <AlertCircle className="text-destructive" />
          ) : item.level === "warning" ? (
            <AlertTriangle className="text-muted-foreground" />
          ) : (
            <CheckCircle2 className="text-primary" />
          )}
          <span className="min-w-0 flex-1 break-words leading-6">{item.message}</span>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => dismissNotification(item.id)}
            className="reveal -my-1 -mr-1 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-fill hover:text-foreground cursor-pointer"
          >
            <X />
          </button>
        </div>
      ))}
    </div>
  );
}

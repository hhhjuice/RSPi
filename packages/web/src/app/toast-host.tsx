import { AlertCircle, AlertTriangle, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useUiRequestStore } from "@/stores/ui-request-store";

export function ToastHost() {
  const notifications = useUiRequestStore((s) => s.notifications);
  const dismissNotification = useUiRequestStore((s) => s.dismissNotification);

  if (notifications.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-10 right-4 z-40 flex w-80 flex-col gap-2"
    >
      {notifications.slice(-4).map((item) => (
        <div
          key={item.id}
          className={cn(
            "pointer-events-auto flex items-start gap-2 rounded-md border bg-surface px-3 py-2.5 text-xs shadow-lg",
            item.level === "error"
              ? "border-red-300 text-red-900"
              : item.level === "warning"
                ? "border-amber-300 text-amber-900"
                : "border-border text-foreground",
          )}
        >
          {item.level === "error" ? (
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
          ) : item.level === "warning" ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
          ) : (
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
          )}
          <span className="min-w-0 flex-1 break-words leading-snug">{item.message}</span>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => dismissNotification(item.id)}
            className="rounded p-0.5 text-muted-foreground hover:bg-muted cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

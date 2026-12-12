import { useCallback, useEffect, useRef } from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, X } from "@/components/icons";
import { useUiRequestStore } from "@/stores/ui-request-store";

export function ToastHost() {
  const notifications = useUiRequestStore((s) => s.notifications);
  const host = useRef<HTMLDivElement>(null);
  const dismiss = useCallback((id: string) => {
    const remove = () => useUiRequestStore.getState().dismissNotification(id);
    const toast = Array.from(host.current?.children ?? []).find((el) => el.getAttribute("data-id") === id);
    if (!toast?.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return remove();
    const exit = toast.animate([{ opacity: 1 }, { opacity: 0, translate: "0 8px" }], { duration: 180, fill: "forwards" });
    exit.onfinish = remove;
  }, []);

  useEffect(() => {
    const timers = notifications
      .filter((x) => x.level === "info")
      .map((x) => setTimeout(() => dismiss(x.id), Math.max(0, 4500 - (Date.now() - x.createdAt))));
    return () => timers.forEach(clearTimeout);
  }, [notifications, dismiss]);

  if (!notifications.length) return null;

  return (
    <div ref={host} aria-live="polite" className="pointer-events-none fixed bottom-6 right-6 z-50 flex w-[360px] max-w-[calc(100vw-48px)] flex-col gap-3">
      {notifications.slice(-4).map((x) => (
        <div key={x.id} data-id={x.id} className="glass-strong group toast pointer-events-auto flex items-start gap-3 rounded-2xl px-4 py-3 text-sm text-foreground">
          {x.level === "error" ? <AlertCircle className="text-destructive" /> : x.level === "warning" ? <AlertTriangle className="text-muted-foreground" /> : <CheckCircle2 className="text-primary" />}
          <span className="min-w-0 flex-1 break-words leading-6">{x.message}</span>
          <button type="button" aria-label="关闭通知" onClick={() => dismiss(x.id)}
            className="reveal -my-1 -mr-1 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-fill hover:text-foreground cursor-pointer">
            <X />
          </button>
        </div>
      ))}
    </div>
  );
}

import * as TabsPrimitive from "@radix-ui/react-tabs";
import { type ComponentPropsWithoutRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export const Tabs = TabsPrimitive.Root;

export function TabsList({ className, children, onClick, onKeyUp, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.List>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!active || active.offsetWidth === 0) {
      setIndicator((prev) => (prev ? null : prev));
      return;
    }
    setIndicator((prev) =>
      prev && prev.left === active.offsetLeft && prev.width === active.offsetWidth
        ? prev
        : { left: active.offsetLeft, width: active.offsetWidth },
    );
  }, []);

  useLayoutEffect(measure);

  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <TabsPrimitive.List
      ref={listRef}
      onClick={(e) => { onClick?.(e); queueMicrotask(measure); }}
      onKeyUp={(e) => { onKeyUp?.(e); queueMicrotask(measure); }}
      className={cn("relative inline-flex items-center gap-1", className)}
      {...props}
    >
      {indicator && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 bottom-1 left-0 rounded-xl bg-fill-strong transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{ width: `${indicator.width}px`, transform: `translateX(${indicator.left}px)` }}
        />
      )}
      {children}
    </TabsPrimitive.List>
  );
}

export const TabsTrigger = ({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>) => (
  <TabsPrimitive.Trigger
    className={cn(
      "relative z-10 inline-flex h-10 items-center justify-center gap-2 rounded-xl px-3 text-sm font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground data-[state=active]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer select-none",
      className,
    )}
    {...props}
  />
);

export const TabsContent = ({ className, ...props }: ComponentPropsWithoutRef<typeof TabsPrimitive.Content>) => (
  <TabsPrimitive.Content className={cn("min-h-0 flex-1 overflow-auto focus-visible:outline-none", className)} {...props} />
);

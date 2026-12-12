import { useEffect, useState } from "react";

// Stop accepting focus and clicks immediately, then unmount after the exit animation.
export function usePopoverPresence(open: boolean) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) { setMounted(true); return; }
    if (!mounted) return;
    const timer = setTimeout(() => setMounted(false), 160);
    return () => clearTimeout(timer);
  }, [open, mounted]);

  return {
    present: open || mounted,
    props: { inert: !open, "aria-hidden": !open, "data-state": open ? "open" : "closed" },
  };
}

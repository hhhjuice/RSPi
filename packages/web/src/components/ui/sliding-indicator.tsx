import { useLayoutEffect, useRef } from "react";

// All choices are measured in the same positioned container, including scrolled lists.
export function SlidingIndicator({ selector }: { selector: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const marker = ref.current!, list = marker.parentElement!;
    const measure = () => {
      const item = list.querySelector<HTMLElement>(selector);
      marker.hidden = !item;
      if (!item) return;
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = item;
      const transform = `translate(${x}px, ${y}px)`;
      if (marker.style.transform && marker.style.transform !== transform && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        marker.animate?.([{ scale: "1" }, { scale: list.classList.contains("segments") ? "1.07 0.96" : ".98 1.08", offset: 0.42 }, { scale: "1" }], { duration: 320 });
      }
      Object.assign(marker.style, { width: width + "px", height: height + "px", transform });
    };
    measure();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(list);
    const changes = new MutationObserver(measure);
    changes.observe(list, { subtree: true, childList: true, attributeFilter: ["aria-selected", "aria-pressed", "aria-checked", "aria-current"] });
    return () => { resize?.disconnect(); changes.disconnect(); };
  }, [selector]);
  return <span aria-hidden="true" ref={ref} className="sliding-indicator" />;
}

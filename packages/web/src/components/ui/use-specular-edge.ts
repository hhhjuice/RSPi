import { type RefObject, useEffect } from "react";

const EDGE_PROXIMITY_PX = 80;
const MAX_SHEEN = 0.6;

const trackedElements = new Set<HTMLElement>();
let attached = false;
let rafId = 0;
let lastPointer: { x: number; y: number } | null = null;

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: none), (pointer: coarse)").matches;
}

function resetAllSheen(): void {
  for (const el of trackedElements) {
    el.style.setProperty("--sheen", "0");
  }
}

function flushSpecular(): void {
  rafId = 0;
  if (!lastPointer || isReducedMotion()) {
    resetAllSheen();
    return;
  }
  const { x, y } = lastPointer;
  for (const el of trackedElements) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;

    const dxOut = Math.max(rect.left - x, 0, x - rect.right);
    const dyOut = Math.max(rect.top - y, 0, y - rect.bottom);
    const outsideDist = Math.hypot(dxOut, dyOut);

    let edgeDist: number;
    if (outsideDist > 0) {
      edgeDist = outsideDist;
    } else {
      edgeDist = Math.min(x - rect.left, rect.right - x, y - rect.top, rect.bottom - y);
    }

    if (edgeDist <= EDGE_PROXIMITY_PX) {
      const sheen = MAX_SHEEN * (1 - edgeDist / EDGE_PROXIMITY_PX);
      el.style.setProperty("--mx", `${(x - rect.left).toFixed(1)}px`);
      el.style.setProperty("--my", `${(y - rect.top).toFixed(1)}px`);
      el.style.setProperty("--sheen", sheen.toFixed(3));
    } else if (el.style.getPropertyValue("--sheen") !== "0") {
      el.style.setProperty("--sheen", "0");
    }
  }
}

function handlePointerMove(e: PointerEvent): void {
  if (e.pointerType === "touch") return;
  lastPointer = { x: e.clientX, y: e.clientY };
  if (!rafId) {
    rafId = window.requestAnimationFrame(flushSpecular);
  }
}

function handlePointerLeave(): void {
  lastPointer = null;
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  resetAllSheen();
}

function ensureGlobalListeners(): void {
  if (attached || typeof window === "undefined") return;
  if (isCoarsePointer()) return;
  attached = true;
  window.addEventListener("pointermove", handlePointerMove, { passive: true });
  document.documentElement.addEventListener("pointerleave", handlePointerLeave, { passive: true });
  window.addEventListener("blur", handlePointerLeave);
}

function releaseGlobalListenersIfEmpty(): void {
  if (!attached || trackedElements.size > 0 || typeof window === "undefined") return;
  attached = false;
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  window.removeEventListener("pointermove", handlePointerMove);
  document.documentElement.removeEventListener("pointerleave", handlePointerLeave);
  window.removeEventListener("blur", handlePointerLeave);
}

/**
 * 为玻璃面板提供跟随光标的边缘镜面反光（通过 CSS 变量 --mx / --my / --sheen 驱动）。
 * 触屏设备与 prefers-reduced-motion 下自动静默。
 */
export function useSpecularEdge(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    trackedElements.add(el);
    ensureGlobalListeners();
    return () => {
      trackedElements.delete(el);
      el.style.removeProperty("--mx");
      el.style.removeProperty("--my");
      el.style.removeProperty("--sheen");
      releaseGlobalListenersIfEmpty();
    };
  }, [ref, enabled]);
}

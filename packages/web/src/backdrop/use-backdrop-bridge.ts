import { useEffect, useRef } from "react";
import { useSessionStore } from "@/stores/session-store";
import { BACKDROP_CONFIG } from "./config";

export interface BackdropSignal {
  /** 智能体是否正在运行（用于平滑驱动海面呼吸）。 */
  running: boolean;
}

type RippleListener = (x: number, y: number, amp: number) => void;
const rippleListeners = new Set<RippleListener>();

/** 从业务交互（如发送首条消息）向外派发一圈指定坐标的水面涟漪。 */
export function emitBackdropRipple(x: number, y: number, amp = BACKDROP_CONFIG.rippleClickAmp): void {
  for (const listener of rippleListeners) {
    listener(x, y, amp);
  }
}

export function subscribeBackdropRipples(listener: RippleListener): () => void {
  rippleListeners.add(listener);
  return () => {
    rippleListeners.delete(listener);
  };
}

/**
 * 将应用业务状态映射为背景信号：
 * - sessionState.status === "running" -> 启动呼吸；从 running 结束时在屏幕中心派发完成涟漪。
 */
export function useBackdropBridge(onRipple: RippleListener) {
  const status = useSessionStore((s) => s.sessionState?.status ?? "idle");

  const signalRef = useRef<BackdropSignal>({
    running: status === "running",
  });

  const onRippleRef = useRef(onRipple);
  onRippleRef.current = onRipple;

  useEffect(() => subscribeBackdropRipples((x, y, amp) => onRippleRef.current(x, y, amp)), []);

  const prevStatusRef = useRef(status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    signalRef.current.running = status === "running";

    if (prev === "running" && status !== "running" && typeof window !== "undefined") {
      onRippleRef.current(
        window.innerWidth * 0.5,
        window.innerHeight * 0.5,
        BACKDROP_CONFIG.rippleCompleteAmp,
      );
    }
  }, [status]);

  return signalRef;
}

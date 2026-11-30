import { useEffect, useRef } from "react";
import { useAssetStore } from "@/stores/asset-store";
import { useSessionStore } from "@/stores/session-store";
import { BACKDROP_CONFIG } from "./config";

export interface BackdropSignal {
  /** 智能体是否正在运行（用于平滑驱动海面呼吸）。 */
  running: boolean;
  /** 扁平化的有效资产 WGS84 范围 [minLon, minLat, maxLon, maxLat] * footprintSlots。 */
  footprints: Float32Array;
  footprintCount: number;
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
 * - sessionState.status === "running" -> 启动呼吸；从 running 结束时在屏幕中心派发完成涟漪；
 * - 当前项目含 spatial.bboxWgs84 的资产（最多 8 个） -> 写入资产范围微光数组。
 */
export function useBackdropBridge(onRipple: RippleListener) {
  const status = useSessionStore((s) => s.sessionState?.status ?? "idle");
  const assets = useAssetStore((s) => s.assets);

  const signalRef = useRef<BackdropSignal>({
    running: status === "running",
    footprints: new Float32Array(BACKDROP_CONFIG.footprintSlots * 4),
    footprintCount: 0,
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

  useEffect(() => {
    const buf = signalRef.current.footprints;
    buf.fill(0);
    let count = 0;
    for (const asset of assets) {
      const bbox = asset.spatial?.bboxWgs84;
      if (!bbox || bbox.length !== 4) continue;
      const [minLon, minLat, maxLon, maxLat] = bbox;
      if (
        !Number.isFinite(minLon) ||
        !Number.isFinite(minLat) ||
        !Number.isFinite(maxLon) ||
        !Number.isFinite(maxLat)
      ) {
        continue;
      }
      const base = count * 4;
      buf[base] = minLon;
      buf[base + 1] = minLat;
      buf[base + 2] = maxLon;
      buf[base + 3] = maxLat;
      count++;
      if (count >= BACKDROP_CONFIG.footprintSlots) break;
    }
    signalRef.current.footprintCount = count;
  }, [assets]);

  return signalRef;
}

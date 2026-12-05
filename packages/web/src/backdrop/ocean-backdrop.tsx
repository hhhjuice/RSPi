import { useCallback, useEffect, useRef, useState } from "react";
import { useAppearanceStore } from "@/stores/appearance-store";
import { useAssetStore } from "@/stores/asset-store";
import { BACKDROP_CONFIG } from "./config";
import { buildParticleField, type ParticleField } from "./particle-field";
import { fitCover, type ViewportFit } from "./projection";
import { FpsWatchdog, type RenderStage, resolveQuality } from "./quality-governor";
import {
  type BackdropPalette,
  createOceanRenderer,
  type OceanRenderer,
  readPaletteFromDocument,
} from "./renderer";
import { RipplePool } from "./ripple-pool";
import { getSubsolarPoint, type SubsolarPoint } from "./solar";
import { useBackdropBridge } from "./use-backdrop-bridge";

const BLOCKED_TARGET_SELECTOR =
  "[data-glass], [role='dialog'], [data-radix-popper-content-wrapper]";

/** 判断指针事件是否命中裸露背景（未落在任何玻璃面板、弹窗或浮层菜单上）。 */
export function isExposedBackdropTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return true;
  return !(target as Element).closest(BLOCKED_TARGET_SELECTOR);
}

function getReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface OceanBackdropProps {
  stage: RenderStage;
  /** 仅用于测试注入或检查涟漪触发事件。 */
  onRippleSpawn?: (x: number, y: number, amp: number) => void;
}

export function OceanBackdrop({ stage, onRippleSpawn }: OceanBackdropProps) {
  const motion = useAppearanceStore((s) => s.motion);
  const resolvedTheme = useAppearanceStore((s) => s.resolvedTheme);
  const autoDegraded = useAppearanceStore((s) => s.autoDegraded);
  const setAutoDegraded = useAppearanceStore((s) => s.setAutoDegraded);
  const assets = useAssetStore((s) => s.assets);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<OceanRenderer | null>(null);
  const fieldRef = useRef<ParticleField | null>(null);
  const fitRef = useRef<ViewportFit | null>(null);
  const paletteRef = useRef<BackdropPalette>(readPaletteFromDocument(resolvedTheme === "dark"));
  const subsolarRef = useRef<SubsolarPoint>(getSubsolarPoint());
  const ripplesRef = useRef(new RipplePool());
  const clockStartRef = useRef<number>(typeof performance !== "undefined" ? performance.now() : 0);
  const breathRef = useRef(0);
  const driftDegRef = useRef(0);
  const onRippleSpawnRef = useRef(onRippleSpawn);
  onRippleSpawnRef.current = onRippleSpawn;

  const [webglSupported, setWebglSupported] = useState(true);
  const [preferCanvas2D, setPreferCanvas2D] = useState(false);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(getReducedMotion);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );

  const nowSec = () => ((typeof performance !== "undefined" ? performance.now() : 0) - clockStartRef.current) / 1000;

  const spawnRipple = useCallback((x: number, y: number, amp: number) => {
    ripplesRef.current.spawn(x, y, amp, nowSec());
    onRippleSpawnRef.current?.(x, y, amp);
  }, []);

  const signalRef = useBackdropBridge(spawnRipple);

  // 监听系统 prefers-reduced-motion 与页面可见性
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onVis = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVis);

    let cleanupMedia = () => {};
    if (typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
      const onChange = () => setReducedMotion(mql.matches);
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        cleanupMedia = () => mql.removeEventListener("change", onChange);
      } else {
        mql.addListener(onChange);
        cleanupMedia = () => mql.removeListener(onChange);
      }
    }

    return () => {
      document.removeEventListener("visibilitychange", onVis);
      cleanupMedia();
    };
  }, []);

  // 每分钟刷新太阳直射点
  useEffect(() => {
    subsolarRef.current = getSubsolarPoint();
    const timer = window.setInterval(() => {
      subsolarRef.current = getSubsolarPoint();
    }, BACKDROP_CONFIG.solarRefreshMs);
    return () => window.clearInterval(timer);
  }, []);

  const quality = resolveQuality({
    motionPref: motion,
    reducedMotion,
    pageVisible,
    webglSupported,
    autoDegraded,
    stage,
  });

  // 主题或资产范围变化时，静态模式下立刻重绘一帧
  useEffect(() => {
    paletteRef.current = readPaletteFromDocument(resolvedTheme === "dark");
    if (quality.mode === "static" && rendererRef.current && fitRef.current) {
      const dpr = Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr);
      rendererRef.current.render({
        timeSec: nowSec(),
        driftDeg: driftDegRef.current,
        breath: 0,
        subsolar: subsolarRef.current,
        ripples: ripplesRef.current.data,
        footprints: signalRef.current.footprints,
        footprintCount: signalRef.current.footprintCount,
        fit: fitRef.current,
        dpr,
        palette: paletteRef.current,
      });
    }
  }, [resolvedTheme, assets, quality.mode, signalRef]);

  // 初始化渲染器与窗口 resize 监听
  useEffect(() => {
    if (motion === "off") {
      rendererRef.current?.dispose();
      rendererRef.current = null;
      setPreferCanvas2D(false);
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = preferCanvas2D
      ? createOceanRenderer(canvas, { preferCanvas2D: true })
      : createOceanRenderer(canvas);
    rendererRef.current = renderer;
    setWebglSupported(Boolean(renderer?.isWebGL));
    if (!renderer) return;

    const rebuild = () => {
      const width = window.innerWidth || 1280;
      const height = window.innerHeight || 720;
      const dpr = Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr);
      const fit = fitCover(width, height);
      const field = buildParticleField(fit);
      fitRef.current = fit;
      fieldRef.current = field;
      renderer.resize(width, height, dpr);
      renderer.setField(field);
      paletteRef.current = readPaletteFromDocument(
        useAppearanceStore.getState().resolvedTheme === "dark",
      );
      renderer.render({
        timeSec: nowSec(),
        driftDeg: driftDegRef.current,
        breath: breathRef.current,
        subsolar: subsolarRef.current,
        ripples: ripplesRef.current.data,
        footprints: signalRef.current.footprints,
        footprintCount: signalRef.current.footprintCount,
        fit,
        dpr,
        palette: paletteRef.current,
      });
    };

    rebuild();

    let resizeTimer: number | null = null;
    const onResize = () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        rebuild();
      }, BACKDROP_CONFIG.resizeDebounceMs);
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      setWebglSupported(false);
    };
    const onContextRestored = () => {
      const restored = renderer.restore ? renderer.restore() : renderer.isWebGL;
      if (!restored) {
        setWebglSupported(false);
        setPreferCanvas2D(true);
        setCanvasEpoch((n) => n + 1);
        return;
      }
      rebuild();
      setWebglSupported(Boolean(renderer.isWebGL));
    };

    window.addEventListener("resize", onResize);
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    return () => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [motion, signalRef, preferCanvas2D, canvasEpoch]);

  // 裸露背景指针监听（仅在未关闭背景时挂载）
  useEffect(() => {
    if (quality.mode !== "animate") return;

    const onPointerDown = (e: PointerEvent) => {
      if (!isExposedBackdropTarget(e.target)) return;
      spawnRipple(e.clientX, e.clientY, BACKDROP_CONFIG.rippleClickAmp);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isExposedBackdropTarget(e.target)) return;
      const spawned = ripplesRef.current.spawnTrail(e.clientX, e.clientY, nowSec());
      if (spawned) {
        onRippleSpawnRef.current?.(e.clientX, e.clientY, BACKDROP_CONFIG.rippleTrailAmp);
      }
    };

    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
    };
  }, [quality.mode, spawnRipple]);

  // 主渲染循环（带帧率上限与低帧率自动降级）
  useEffect(() => {
    if (quality.mode === "off" || quality.mode === "paused") return;
    const renderer = rendererRef.current;
    const fit = fitRef.current;
    if (!renderer || !fit) return;

    if (quality.mode === "static") {
      const dpr = Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr);
      renderer.render({
        timeSec: nowSec(),
        driftDeg: driftDegRef.current,
        breath: 0,
        subsolar: subsolarRef.current,
        ripples: ripplesRef.current.data,
        footprints: signalRef.current.footprints,
        footprintCount: signalRef.current.footprintCount,
        fit,
        dpr,
        palette: paletteRef.current,
      });
      return;
    }

    const minFrameMs = quality.fpsCap > 0 ? 1000 / quality.fpsCap : 0;
    const watchdog = new FpsWatchdog();
    let rafId = 0;
    let lastRafMs: number | undefined;
    let lastDrawMs = 0;

    const tick = (nowMs: number) => {
      rafId = window.requestAnimationFrame(tick);

      if (watchdog.sample(nowMs, lastRafMs)) {
        setAutoDegraded(true);
        return;
      }
      const dtSec = lastRafMs === undefined ? 0.016 : Math.min(0.1, (nowMs - lastRafMs) / 1000);
      lastRafMs = nowMs;

      // 连续累积漂移和呼吸平滑值
      driftDegRef.current = (driftDegRef.current + BACKDROP_CONFIG.driftDegPerSec * dtSec) % 360;
      const targetBreath = signalRef.current.running ? 1 : 0;
      const breathStep = Math.min(1, dtSec / 0.6);
      breathRef.current += (targetBreath - breathRef.current) * breathStep;

      // 三栏态限帧（30fps）
      if (minFrameMs > 0 && lastDrawMs > 0 && nowMs - lastDrawMs < minFrameMs - 1) {
        return;
      }
      lastDrawMs = nowMs;

      const currentFit = fitRef.current;
      const currentRenderer = rendererRef.current;
      if (!currentFit || !currentRenderer) return;

      const t = (nowMs - clockStartRef.current) / 1000;
      ripplesRef.current.prune(t);
      const dpr = Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr);

      currentRenderer.render({
        timeSec: t,
        driftDeg: driftDegRef.current,
        breath: breathRef.current,
        subsolar: subsolarRef.current,
        ripples: ripplesRef.current.data,
        footprints: signalRef.current.footprints,
        footprintCount: signalRef.current.footprintCount,
        fit: currentFit,
        dpr,
        palette: paletteRef.current,
      });
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [quality.mode, quality.fpsCap, setAutoDegraded, signalRef]);

  if (motion === "off") return null;

  return (
    <canvas
      key={canvasEpoch}
      ref={canvasRef}
      aria-hidden="true"
      data-testid="ocean-backdrop"
      data-mode={quality.mode}
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}

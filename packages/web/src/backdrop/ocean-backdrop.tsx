import { useEffect, useRef, useState } from "react";
import { useAppearanceStore } from "@/stores/appearance-store";
import { useChatStore } from "@/stores/chat-store";
import { buildParticleField } from "./particle-field";
import { BACKDROP_CONFIG, fitCover, type ViewportFit } from "./projection";
import { FpsWatchdog, type RenderStage, resolveQuality } from "./quality-governor";
import { createOceanRenderer, type OceanRenderer, readPaletteFromDocument } from "./renderer";
import { getSubsolarPoint } from "./solar";

const getReducedMotion = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function OceanBackdrop({ stage }: { stage: RenderStage }) {
  const motion = useAppearanceStore((s) => s.motion), resolvedTheme = useAppearanceStore((s) => s.resolvedTheme);
  const autoDegraded = useAppearanceStore((s) => s.autoDegraded), setAutoDegraded = useAppearanceStore((s) => s.setAutoDegraded);
  const streaming = useChatStore((s) => s.streamingMessageId !== null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null), rendererRef = useRef<OceanRenderer | null>(null);
  const fitRef = useRef<ViewportFit | null>(null), paletteRef = useRef(readPaletteFromDocument(resolvedTheme === "dark"));
  const subsolarRef = useRef(getSubsolarPoint()), driftRef = useRef(0);
  const [webglOk, setWebglOk] = useState(true), [prefer2D, setPrefer2D] = useState(false), [epoch, setEpoch] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(getReducedMotion);
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onVis = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVis);
    let cleanMedia = () => {};
    if (typeof window.matchMedia === "function") {
      const mql = window.matchMedia("(prefers-reduced-motion: reduce)"), onChange = () => setReducedMotion(mql.matches);
      if (typeof mql.addEventListener === "function") { mql.addEventListener("change", onChange); cleanMedia = () => mql.removeEventListener("change", onChange); }
      else { mql.addListener(onChange); cleanMedia = () => mql.removeListener(onChange); }
    }
    const solarTimer = window.setInterval(() => { if (document.visibilityState !== "hidden") subsolarRef.current = getSubsolarPoint(); }, BACKDROP_CONFIG.solarRefreshMs);
    return () => { document.removeEventListener("visibilitychange", onVis); cleanMedia(); window.clearInterval(solarTimer); };
  }, []);

  const quality = resolveQuality({ motionPref: motion, reducedMotion, pageVisible: visible, webglSupported: webglOk, autoDegraded, stage, streaming });
  const drawOnce = () => {
    if (!rendererRef.current || !fitRef.current) return;
    rendererRef.current.render({ driftDeg: driftRef.current, subsolar: subsolarRef.current, fit: fitRef.current, dpr: Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr), palette: paletteRef.current });
  };

  useEffect(() => { paletteRef.current = readPaletteFromDocument(resolvedTheme === "dark"); if (quality.mode === "static") drawOnce(); }, [resolvedTheme, quality.mode]);

  useEffect(() => {
    if (motion === "off") { rendererRef.current?.dispose(); rendererRef.current = null; setPrefer2D(false); return; }
    const canvas = canvasRef.current;
    if (!canvas) return;
    let lostTimer: number | null = null, resizeTimer: number | null = null;
    const clearLost = () => { if (lostTimer !== null) { window.clearTimeout(lostTimer); lostTimer = null; } };
    const swapTo2D = () => { clearLost(); setWebglOk(false); setPrefer2D(true); setEpoch((n) => n + 1); };
    let rebuild = () => {};

    const renderer = createOceanRenderer(canvas, {
      ...(prefer2D ? { preferCanvas2D: true } : {}),
      onContextLost: () => { setWebglOk(false); clearLost(); lostTimer = window.setTimeout(swapTo2D, 1500); },
      onContextRestored: (ok) => { clearLost(); if (!ok) { swapTo2D(); return; } rebuild(); setWebglOk(true); },
    });
    if (!renderer && !prefer2D) { swapTo2D(); return; }
    rendererRef.current = renderer; setWebglOk(Boolean(renderer?.isWebGL));
    if (!renderer) return;

    rebuild = () => {
      const w = window.innerWidth || 1280, h = window.innerHeight || 720, dpr = Math.min(window.devicePixelRatio || 1, BACKDROP_CONFIG.maxDpr), fit = fitCover(w, h);
      fitRef.current = fit; renderer.resize(w, h, dpr); renderer.setField(buildParticleField(fit));
      paletteRef.current = readPaletteFromDocument(useAppearanceStore.getState().resolvedTheme === "dark");
      drawOnce();
    };
    rebuild();

    const onResize = () => { if (resizeTimer !== null) window.clearTimeout(resizeTimer); resizeTimer = window.setTimeout(() => { resizeTimer = null; rebuild(); }, BACKDROP_CONFIG.resizeDebounceMs); };
    window.addEventListener("resize", onResize);
    return () => { clearLost(); if (resizeTimer !== null) window.clearTimeout(resizeTimer); window.removeEventListener("resize", onResize); renderer.dispose(); rendererRef.current = null; };
  }, [motion, prefer2D, epoch]);

  useEffect(() => {
    if (quality.mode === "off" || quality.mode === "paused" || !rendererRef.current || !fitRef.current) return;
    if (quality.mode === "static") { drawOnce(); return; }
    const minMs = quality.fpsCap > 0 ? 1000 / quality.fpsCap : 0, paced = quality.fpsCap > 0 && quality.fpsCap <= 15, watchdog = new FpsWatchdog();
    let rafId = 0, paceTimer: number | null = null, lastMs: number | undefined;
    const tick = (now: number) => {
      if (!paced && watchdog.sample(now, lastMs)) { setAutoDegraded(true); return; }
      driftRef.current = (driftRef.current + BACKDROP_CONFIG.driftDegPerSec * (lastMs === undefined ? 0.016 : Math.min(0.5, (now - lastMs) / 1000))) % 360;
      lastMs = now; drawOnce();
      if (paced) paceTimer = window.setTimeout(() => { paceTimer = null; rafId = window.requestAnimationFrame(tick); }, minMs);
      else rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => { window.cancelAnimationFrame(rafId); if (paceTimer !== null) window.clearTimeout(paceTimer); };
  }, [quality.mode, quality.fpsCap, setAutoDegraded]);

  if (motion === "off") return null;
  return <canvas key={epoch} ref={canvasRef} aria-hidden="true" data-testid="ocean-backdrop" data-mode={quality.mode} className="pointer-events-none fixed inset-0 z-0 h-full w-full" />;
}

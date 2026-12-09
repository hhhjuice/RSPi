import type { MotionPref } from "@/stores/appearance-store";
import { BACKDROP_CONFIG } from "./projection";

export type RenderStage = "welcome" | "workspace";
export type QualityMode = "off" | "static" | "paused" | "animate";

export interface QualityInput {
  motionPref: MotionPref; reducedMotion: boolean; pageVisible: boolean;
  webglSupported: boolean; autoDegraded: boolean; stage: RenderStage; streaming?: boolean;
}
export interface QualityDecision { mode: QualityMode; fpsCap: number; }

export function resolveQuality(input: QualityInput): QualityDecision {
  if (input.motionPref === "off") return { mode: "off", fpsCap: 0 };
  if (input.motionPref === "static" || input.reducedMotion || !input.webglSupported || input.autoDegraded) {
    return { mode: "static", fpsCap: 0 };
  }
  if (!input.pageVisible || (input.stage === "workspace" && input.streaming)) return { mode: "paused", fpsCap: 0 };
  return { mode: "animate", fpsCap: input.stage === "welcome" ? BACKDROP_CONFIG.welcomeFpsCap : BACKDROP_CONFIG.workspaceFpsCap };
}

export class FpsWatchdog {
  private readonly thresholdFps: number;
  private readonly windowMs: number;
  private readonly requiredWindows: number;
  private windowStartMs: number | null = null;
  private frameCount = 0;
  private lowWindows = 0;

  constructor(opt?: { thresholdFps?: number; windowMs?: number; requiredWindows?: number }) {
    this.thresholdFps = opt?.thresholdFps ?? BACKDROP_CONFIG.degradeFpsThreshold;
    this.windowMs = opt?.windowMs ?? BACKDROP_CONFIG.degradeWindowMs;
    this.requiredWindows = opt?.requiredWindows ?? BACKDROP_CONFIG.degradeWindowsRequired;
  }

  reset() { this.windowStartMs = null; this.frameCount = 0; this.lowWindows = 0; }

  sample(nowMs: number, prevMs?: number): boolean {
    if (prevMs !== undefined && nowMs - prevMs > 1000) { this.reset(); return false; }
    if (this.windowStartMs === null) { this.windowStartMs = nowMs; this.frameCount = 0; return false; }
    this.frameCount++;
    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < this.windowMs) return false;
    const avgFps = (this.frameCount * 1000) / elapsed;
    this.windowStartMs = nowMs; this.frameCount = 0;
    if (avgFps < this.thresholdFps) return ++this.lowWindows >= this.requiredWindows;
    this.lowWindows = 0;
    return false;
  }
}

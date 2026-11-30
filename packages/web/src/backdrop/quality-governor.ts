import type { MotionPref } from "@/stores/appearance-store";
import { BACKDROP_CONFIG } from "./config";

export type RenderStage = "welcome" | "workspace";
export type QualityMode = "off" | "static" | "paused" | "animate";

export interface QualityInput {
  motionPref: MotionPref;
  reducedMotion: boolean;
  pageVisible: boolean;
  webglSupported: boolean;
  autoDegraded: boolean;
  stage: RenderStage;
}

export interface QualityDecision {
  mode: QualityMode;
  fpsCap: number;
}

/**
 * 按优先级决定当前背景渲染模式与帧率上限：
 * 1. 用户关闭 -> off（不挂画布）
 * 2. 静态偏好 / 系统减弱动态 / WebGL 不可用 / 自动降级 -> static（仅渲染单帧）
 * 3. 标签页不可见 -> paused（挂起循环）
 * 4. 其余 -> animate（欢迎态 60fps，三栏态 30fps）
 */
export function resolveQuality(input: QualityInput): QualityDecision {
  if (input.motionPref === "off") {
    return { mode: "off", fpsCap: 0 };
  }
  if (
    input.motionPref === "static" ||
    input.reducedMotion ||
    !input.webglSupported ||
    input.autoDegraded
  ) {
    return { mode: "static", fpsCap: 0 };
  }
  if (!input.pageVisible) {
    return { mode: "paused", fpsCap: 0 };
  }
  return {
    mode: "animate",
    fpsCap:
      input.stage === "welcome"
        ? BACKDROP_CONFIG.welcomeFpsCap
        : BACKDROP_CONFIG.workspaceFpsCap,
  };
}

/**
 * 低帧率看门狗：在连续 N 个时间窗口内观察到 rAF 回调频率低于阈值时，建议自动降级。
 */
export class FpsWatchdog {
  private readonly thresholdFps: number;
  private readonly windowMs: number;
  private readonly requiredWindows: number;

  private windowStartMs: number | null = null;
  private frameCount = 0;
  private lowWindows = 0;

  constructor(options?: {
    thresholdFps?: number;
    windowMs?: number;
    requiredWindows?: number;
  }) {
    this.thresholdFps = options?.thresholdFps ?? BACKDROP_CONFIG.degradeFpsThreshold;
    this.windowMs = options?.windowMs ?? BACKDROP_CONFIG.degradeWindowMs;
    this.requiredWindows = options?.requiredWindows ?? BACKDROP_CONFIG.degradeWindowsRequired;
  }

  reset(): void {
    this.windowStartMs = null;
    this.frameCount = 0;
    this.lowWindows = 0;
  }

  /**
   * 每次 rAF 触发时调用。返回 true 表示已满足自动降级条件。
   * 对超出 1 秒的单帧间隔（例如标签页刚切回或系统休眠唤醒）做重置，避免误判。
   */
  sample(nowMs: number, prevFrameMs?: number): boolean {
    if (prevFrameMs !== undefined && nowMs - prevFrameMs > 1000) {
      this.reset();
      return false;
    }
    if (this.windowStartMs === null) {
      this.windowStartMs = nowMs;
      this.frameCount = 0;
      return false;
    }
    this.frameCount++;
    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < this.windowMs) return false;

    const avgFps = (this.frameCount * 1000) / elapsed;
    this.windowStartMs = nowMs;
    this.frameCount = 0;

    if (avgFps < this.thresholdFps) {
      this.lowWindows++;
      return this.lowWindows >= this.requiredWindows;
    }
    this.lowWindows = 0;
    return false;
  }
}

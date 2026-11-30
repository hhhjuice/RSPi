import { BACKDROP_CONFIG } from "./config";

/**
 * 16 槽环形同心圆涟漪池：
 * - 每槽存储 [x, y, startTimeSec, amplitude] 四个 float，可直接上传到 WebGL uniform4fv；
 * - 槽满后覆盖最旧槽；超过生命周期自动清理；
 * - 指针滑动尾迹内置时间与位移双节流。
 */
export class RipplePool {
  readonly capacity: number;
  readonly durationSec: number;
  readonly trailMinSec: number;
  readonly trailMinDistPx: number;
  readonly trailAmp: number;
  readonly data: Float32Array;

  private cursor = 0;
  private lastTrailTime = -Infinity;
  private lastTrailX = Number.NaN;
  private lastTrailY = Number.NaN;

  constructor(options?: {
    capacity?: number;
    durationSec?: number;
    trailMinSec?: number;
    trailMinDistPx?: number;
    trailAmp?: number;
  }) {
    this.capacity = options?.capacity ?? BACKDROP_CONFIG.rippleSlots;
    this.durationSec = options?.durationSec ?? BACKDROP_CONFIG.rippleDurationSec;
    this.trailMinSec = options?.trailMinSec ?? BACKDROP_CONFIG.rippleTrailMinSec;
    this.trailMinDistPx = options?.trailMinDistPx ?? BACKDROP_CONFIG.rippleTrailMinDistPx;
    this.trailAmp = options?.trailAmp ?? BACKDROP_CONFIG.rippleTrailAmp;
    this.data = new Float32Array(this.capacity * 4);
    this.clear();
  }

  clear(): void {
    for (let i = 0; i < this.capacity; i++) {
      const base = i * 4;
      this.data[base] = 0;
      this.data[base + 1] = 0;
      this.data[base + 2] = -1000;
      this.data[base + 3] = 0;
    }
    this.cursor = 0;
    this.lastTrailTime = -Infinity;
    this.lastTrailX = Number.NaN;
    this.lastTrailY = Number.NaN;
  }

  /** 写入一条新涟漪，返回写入槽位索引。 */
  spawn(x: number, y: number, amp: number, nowSec: number): number {
    const slot = this.cursor;
    const base = slot * 4;
    this.data[base] = x;
    this.data[base + 1] = y;
    this.data[base + 2] = nowSec;
    this.data[base + 3] = amp;
    this.cursor = (this.cursor + 1) % this.capacity;
    return slot;
  }

  /** 节流生成指针滑动尾迹涟漪；若未满足时间或位移阈值返回 false。 */
  spawnTrail(x: number, y: number, nowSec: number): boolean {
    if (nowSec - this.lastTrailTime < this.trailMinSec) return false;
    if (Number.isFinite(this.lastTrailX) && Number.isFinite(this.lastTrailY)) {
      const dx = x - this.lastTrailX;
      const dy = y - this.lastTrailY;
      if (dx * dx + dy * dy < this.trailMinDistPx * this.trailMinDistPx) {
        return false;
      }
    }
    this.lastTrailTime = nowSec;
    this.lastTrailX = x;
    this.lastTrailY = y;
    this.spawn(x, y, this.trailAmp, nowSec);
    return true;
  }

  /** 清理超过生命周期的槽位（将振幅置 0）。 */
  prune(nowSec: number): void {
    for (let i = 0; i < this.capacity; i++) {
      const base = i * 4;
      if (this.data[base + 3] > 0 && nowSec - this.data[base + 2] > this.durationSec) {
        this.data[base + 3] = 0;
      }
    }
  }

  /** 统计当前有效涟漪数。 */
  activeCount(nowSec: number): number {
    let count = 0;
    for (let i = 0; i < this.capacity; i++) {
      const base = i * 4;
      const amp = this.data[base + 3];
      const age = nowSec - this.data[base + 2];
      // Float32Array 存储时间戳存在约 1e-6 舍入误差，允许极小负容差
      if (amp > 0 && age >= -1e-4 && age <= this.durationSec) {
        count++;
      }
    }
    return count;
  }
}

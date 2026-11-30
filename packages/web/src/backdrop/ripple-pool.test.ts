import { describe, expect, test } from "vitest";
import { RipplePool } from "./ripple-pool";

describe("RipplePool", () => {
  test("16 槽满后按环形顺序覆盖最旧槽位", () => {
    const pool = new RipplePool();
    for (let i = 0; i < 16; i++) {
      expect(pool.spawn(i * 10, i * 20, 1.0, 1.0 + i * 0.05)).toBe(i);
    }
    expect(pool.activeCount(1.8)).toBe(16);

    // 第 17 次写入覆盖槽位 0
    expect(pool.spawn(999, 888, 0.8, 2.0)).toBe(0);
    expect(pool.data[0]).toBe(999);
    expect(pool.data[1]).toBe(888);
    expect(pool.data[2]).toBe(2.0);
    expect(pool.data[3]).toBeCloseTo(0.8);
  });

  test("超过 2.4s 生命周期后自动失效并被 prune 清理", () => {
    const pool = new RipplePool();
    pool.spawn(100, 200, 1.0, 10.0);
    expect(pool.activeCount(12.3)).toBe(1);
    expect(pool.activeCount(12.5)).toBe(0);

    pool.prune(12.5);
    expect(pool.data[3]).toBe(0);
  });

  test("滑动尾迹满足时间与位移双节流约束", () => {
    const pool = new RipplePool();
    // 首次滑动立即生成
    expect(pool.spawnTrail(100, 100, 1.0)).toBe(true);
    // 间隔不足 64ms 即使位移很大也被忽略
    expect(pool.spawnTrail(200, 200, 1.03)).toBe(false);
    // 时间足够但位移不足 24px 也被忽略
    expect(pool.spawnTrail(110, 105, 1.1)).toBe(false);
    // 时间与位移同时满足后生成
    expect(pool.spawnTrail(140, 100, 1.1)).toBe(true);
    expect(pool.activeCount(1.1)).toBe(2);
  });
});

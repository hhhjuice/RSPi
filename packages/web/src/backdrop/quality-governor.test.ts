import { describe, expect, test } from "vitest";
import { FpsWatchdog, resolveQuality } from "./quality-governor";

describe("quality-governor", () => {
  const base = {
    motionPref: "full" as const,
    reducedMotion: false,
    pageVisible: true,
    webglSupported: true,
    autoDegraded: false,
    stage: "welcome" as const,
  };

  test("按优先级判定 off / static / paused / animate 与帧率上限", () => {
    expect(resolveQuality(base)).toEqual({ mode: "animate", fpsCap: 60 });
    expect(resolveQuality({ ...base, stage: "workspace" })).toEqual({ mode: "animate", fpsCap: 30 });

    // off 优先级最高
    expect(resolveQuality({ ...base, motionPref: "off" })).toEqual({ mode: "off", fpsCap: 0 });
    // static / 减弱动态 / 无 WebGL / 自动降级 -> static
    expect(resolveQuality({ ...base, motionPref: "static" })).toEqual({ mode: "static", fpsCap: 0 });
    expect(resolveQuality({ ...base, reducedMotion: true })).toEqual({ mode: "static", fpsCap: 0 });
    expect(resolveQuality({ ...base, webglSupported: false })).toEqual({ mode: "static", fpsCap: 0 });
    expect(resolveQuality({ ...base, autoDegraded: true })).toEqual({ mode: "static", fpsCap: 0 });
    // 标签页不可见 -> paused
    expect(resolveQuality({ ...base, pageVisible: false })).toEqual({ mode: "paused", fpsCap: 0 });
  });

  test("FpsWatchdog 在连续 2 个 3s 窗口低于 40fps 时触发降级，恢复后计数清零", () => {
    const dog = new FpsWatchdog();
    let t = 0;

    // 第 1 个窗口：30fps（每帧 33.3ms）持续 3s -> 1 个低帧率窗口，不降级
    let degraded = false;
    for (let i = 0; i <= 92; i++) {
      const prev = i === 0 ? undefined : t - 33.3;
      degraded = dog.sample(t, prev);
      t += 33.3;
    }
    expect(degraded).toBe(false);

    // 插入一个正常 60fps 窗口 -> 重置计数
    for (let i = 0; i <= 185; i++) {
      degraded = dog.sample(t, t - 16.6);
      t += 16.6;
    }
    expect(degraded).toBe(false);

    // 连续 2 个低帧率窗口（25fps，每帧 40ms）-> 触发降级
    let triggered = false;
    for (let i = 0; i < 160; i++) {
      if (dog.sample(t, t - 40)) {
        triggered = true;
        break;
      }
      t += 40;
    }
    expect(triggered).toBe(true);
  });
});

import { describe, expect, test } from "vitest";
import { FpsWatchdog, resolveQuality } from "./quality-governor";

describe("quality-governor", () => {
  const base = { motionPref: "full" as const, reducedMotion: false, pageVisible: true, webglSupported: true, autoDegraded: false, stage: "welcome" as const };

  test("按优先级判定 off / static / paused / animate 与帧率上限（工作台 4fps，流式暂停）", () => {
    expect(resolveQuality(base)).toEqual({ mode: "animate", fpsCap: 60 });
    expect(resolveQuality({ ...base, stage: "workspace" })).toEqual({ mode: "animate", fpsCap: 4 });
    expect(resolveQuality({ ...base, stage: "workspace", streaming: true })).toEqual({ mode: "paused", fpsCap: 0 });
    expect(resolveQuality({ ...base, motionPref: "off" })).toEqual({ mode: "off", fpsCap: 0 });
    for (const patch of [{ motionPref: "static" as const }, { reducedMotion: true }, { webglSupported: false }, { autoDegraded: true }]) {
      expect(resolveQuality({ ...base, ...patch })).toEqual({ mode: "static", fpsCap: 0 });
    }
    expect(resolveQuality({ ...base, pageVisible: false })).toEqual({ mode: "paused", fpsCap: 0 });
  });

  test("FpsWatchdog 连续 2 个 3s 低帧窗口降级，恢复后计数清零", () => {
    const dog = new FpsWatchdog();
    let t = 0, degraded = false, triggered = false;
    for (let i = 0; i <= 92; i++, t += 33.3) degraded = dog.sample(t, i === 0 ? undefined : t - 33.3);
    expect(degraded).toBe(false);
    for (let i = 0; i <= 185; i++, t += 16.6) degraded = dog.sample(t, t - 16.6);
    expect(degraded).toBe(false);
    for (let i = 0; i < 160 && !triggered; i++, t += 40) triggered = dog.sample(t, t - 40);
    expect(triggered).toBe(true);
  });
});

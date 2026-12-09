import { describe, expect, test } from "vitest";
import { fitCover, latDegToMillerY, lonLatToScreen, millerYToLatDeg, wrapLonDeg } from "./projection";

describe("Miller projection", () => {
  test("纬度正反算误差 < 1e-6，经度回绕连续，fitCover 覆盖完整视口", () => {
    for (const lat of [0, 39.9, 40.7, -33.8, 78.2, -74.9]) {
      expect(Math.abs(millerYToLatDeg(latDegToMillerY(lat)) - lat)).toBeLessThan(1e-6);
    }
    expect(wrapLonDeg(181)).toBeCloseTo(-179, 6);
    expect(wrapLonDeg(-181)).toBeCloseTo(179, 6);
    expect(wrapLonDeg(540)).toBeCloseTo(-180, 6);

    const wide = fitCover(1920, 1080);
    expect(wide.worldWidthPx).toBeGreaterThanOrEqual(1920 - 1e-6);
    expect(wide.yCenter).toBeGreaterThan(0);
    const [sxBefore] = lonLatToScreen(179.9, 20, wide, 0);
    const [sxAfter] = lonLatToScreen(179.9, 20, wide, 0.2);
    expect(sxAfter + wide.worldWidthPx - sxBefore).toBeCloseTo((0.2 / 360) * wide.worldWidthPx, 4);

    const tall = fitCover(1024, 900);
    expect(tall.worldWidthPx).toBeGreaterThanOrEqual(1024 - 1e-6);
    expect(tall.yVisibleTop).toBeGreaterThan(tall.yVisibleBottom);
  });
});

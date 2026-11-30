import { describe, expect, test } from "vitest";
import {
  fitCover,
  latDegToMillerY,
  lonLatToMiller,
  lonLatToScreen,
  millerToLonLat,
  millerYToLatDeg,
  wrapLonDeg,
} from "./projection";

describe("Miller projection", () => {
  test("正反算往返误差小于 1e-6", () => {
    const samples: Array<[number, number]> = [
      [0, 0],
      [116.4, 39.9],
      [-74.0, 40.7],
      [135.5, -33.8],
      [-179.5, 78.2],
      [179.5, -74.9],
    ];
    for (const [lon, lat] of samples) {
      const [x, y] = lonLatToMiller(lon, lat);
      const [lon2, lat2] = millerToLonLat(x, y);
      expect(Math.abs(lon2 - lon)).toBeLessThan(1e-6);
      expect(Math.abs(lat2 - lat)).toBeLessThan(1e-6);
      expect(Math.abs(millerYToLatDeg(latDegToMillerY(lat)) - lat)).toBeLessThan(1e-6);
    }
  });

  test("漂移后经度无缝回绕连续", () => {
    expect(wrapLonDeg(181)).toBeCloseTo(-179, 6);
    expect(wrapLonDeg(-181)).toBeCloseTo(179, 6);
    expect(wrapLonDeg(540)).toBeCloseTo(-180, 6);

    const fit = fitCover(1920, 1080);
    const [sxBefore] = lonLatToScreen(179.9, 20, fit, 0);
    const [sxAfter] = lonLatToScreen(179.9, 20, fit, 0.2);
    // 从 +179.9° 漂移 +0.2° 绕回到 -179.9°，水平偏移量应刚好相差一个周期 worldWidthPx
    const expectedShift = (0.2 / 360) * fit.worldWidthPx;
    expect(sxAfter + fit.worldWidthPx - sxBefore).toBeCloseTo(expectedShift, 4);
  });

  test("fitCover 覆盖完整视口且无负值", () => {
    const wide = fitCover(1920, 1080);
    expect(wide.worldWidthPx).toBeGreaterThanOrEqual(1920 - 1e-6);
    expect(wide.yCenter).toBeGreaterThan(0);

    const tall = fitCover(1024, 900);
    expect(tall.worldWidthPx).toBeGreaterThanOrEqual(1024 - 1e-6);
    expect(tall.yVisibleTop).toBeGreaterThan(tall.yVisibleBottom);
  });
});

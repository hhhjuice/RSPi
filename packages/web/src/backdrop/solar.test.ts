import { describe, expect, test } from "vitest";
import { getSubsolarPoint } from "./solar";

describe("solar subsolar calculation", () => {
  test("春分直射点纬度接近 0°，夏至接近 +23.44°，冬至接近 -23.44°", () => {
    const springEquinox = getSubsolarPoint(new Date("2026-03-20T12:00:00Z"));
    expect(Math.abs(springEquinox.latDeg)).toBeLessThan(1.0);

    const summerSolstice = getSubsolarPoint(new Date("2026-06-21T12:00:00Z"));
    expect(summerSolstice.latDeg).toBeGreaterThan(22.8);
    expect(summerSolstice.latDeg).toBeLessThan(24.0);

    const winterSolstice = getSubsolarPoint(new Date("2026-12-21T12:00:00Z"));
    expect(winterSolstice.latDeg).toBeLessThan(-22.8);
    expect(winterSolstice.latDeg).toBeGreaterThan(-24.0);
  });

  test("UTC 正午太阳直射点经度接近 0°，UTC 06:00 接近东经 90°", () => {
    const noon = getSubsolarPoint(new Date("2026-06-15T12:00:00Z"));
    expect(Math.abs(noon.lonDeg)).toBeLessThan(3.0);

    const morning = getSubsolarPoint(new Date("2026-06-15T06:00:00Z"));
    expect(Math.abs(morning.lonDeg - 90)).toBeLessThan(3.0);
  });
});

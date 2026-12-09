import { describe, expect, test } from "vitest";
import { getSubsolarPoint } from "./solar";

describe("solar subsolar calculation", () => {
  test("二分二至纬度与 UTC 经度准确", () => {
    expect(Math.abs(getSubsolarPoint(new Date("2026-03-20T12:00:00Z")).latDeg)).toBeLessThan(1.0);
    const summer = getSubsolarPoint(new Date("2026-06-21T12:00:00Z")).latDeg;
    expect(summer).toBeGreaterThan(22.8);
    expect(summer).toBeLessThan(24.0);
    const winter = getSubsolarPoint(new Date("2026-12-21T12:00:00Z")).latDeg;
    expect(winter).toBeLessThan(-22.8);
    expect(winter).toBeGreaterThan(-24.0);
    expect(Math.abs(getSubsolarPoint(new Date("2026-06-15T12:00:00Z")).lonDeg)).toBeLessThan(3.0);
    expect(Math.abs(getSubsolarPoint(new Date("2026-06-15T06:00:00Z")).lonDeg - 90)).toBeLessThan(3.0);
  });
});

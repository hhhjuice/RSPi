import { describe, expect, test } from "vitest";
import { decodeLandMask, LAND_MASK_HEIGHT, LAND_MASK_WIDTH } from "./land-mask";
import { latDegToMillerY, MILLER_Y_MAX } from "./projection";

function sampleMask(mask: Uint8Array, lonDeg: number, latDeg: number): number {
  const col = Math.max(0, Math.min(LAND_MASK_WIDTH - 1, Math.floor(((lonDeg + 180) / 360) * LAND_MASK_WIDTH)));
  const row = Math.max(0, Math.min(LAND_MASK_HEIGHT - 1, Math.floor(((MILLER_Y_MAX - latDegToMillerY(latDeg)) / (2 * MILLER_Y_MAX)) * LAND_MASK_HEIGHT)));
  return mask[row * LAND_MASK_WIDTH + col];
}

describe("land-mask", () => {
  test("解码长度严格一致且关键海陆判定准确", () => {
    const mask = decodeLandMask();
    expect(mask).toBeInstanceOf(Uint8Array);
    expect(mask.length).toBe(LAND_MASK_WIDTH * LAND_MASK_HEIGHT);
    for (const [lon, lat, expected] of [[20, 0, 1], [-150, 0, 0], [105, 35, 1], [135, -25, 1], [-35, 30, 0]] as const) {
      expect(sampleMask(mask, lon, lat)).toBe(expected);
    }
  });
});

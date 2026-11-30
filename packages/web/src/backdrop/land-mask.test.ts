import { describe, expect, test } from "vitest";
import { decodeLandMask, LAND_MASK_HEIGHT, LAND_MASK_WIDTH } from "./land-mask";
import { latDegToMillerY, MILLER_Y_MAX } from "./projection";

function sampleMask(mask: Uint8Array, lonDeg: number, latDeg: number): number {
  const col = Math.max(
    0,
    Math.min(LAND_MASK_WIDTH - 1, Math.floor(((lonDeg + 180) / 360) * LAND_MASK_WIDTH)),
  );
  const y = latDegToMillerY(latDeg);
  const row = Math.max(
    0,
    Math.min(
      LAND_MASK_HEIGHT - 1,
      Math.floor(((MILLER_Y_MAX - y) / (2 * MILLER_Y_MAX)) * LAND_MASK_HEIGHT),
    ),
  );
  return mask[row * LAND_MASK_WIDTH + col];
}

describe("land-mask", () => {
  test("解码后的掩膜长度与尺寸严格一致", () => {
    const mask = decodeLandMask();
    expect(mask).toBeInstanceOf(Uint8Array);
    expect(mask.length).toBe(LAND_MASK_WIDTH * LAND_MASK_HEIGHT);
  });

  test("关键陆地与海洋坐标点判定准确", () => {
    const mask = decodeLandMask();
    // 刚果盆地 (20°E, 0°) 陆地
    expect(sampleMask(mask, 20, 0)).toBe(1);
    // 太平洋中部 (150°W, 0°) 海洋
    expect(sampleMask(mask, -150, 0)).toBe(0);
    // 中国中部 (105°E, 35°N) 陆地
    expect(sampleMask(mask, 105, 35)).toBe(1);
    // 澳大利亚内陆 (135°E, 25°S) 陆地
    expect(sampleMask(mask, 135, -25)).toBe(1);
    // 北大西洋 (35°W, 30°N) 海洋
    expect(sampleMask(mask, -35, 30)).toBe(0);
  });
});

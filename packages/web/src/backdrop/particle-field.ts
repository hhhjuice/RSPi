import { BACKDROP_CONFIG } from "./config";
import { decodeLandMask, LAND_MASK_HEIGHT, LAND_MASK_WIDTH } from "./land-mask";
import { MILLER_Y_MAX, millerYToLatDeg, type ViewportFit } from "./projection";

export interface ParticleField {
  /** 每个粒子占 4 个 float：[lonDeg, latDeg, kindAndEdge, seed]。 */
  buffer: Float32Array;
  count: number;
  landCount: number;
  oceanCount: number;
}

/** 轻量确定性哈希（返回 [0, 1)），避免每次 resize 闪烁随机排布。 */
function hash2d(x: number, y: number, salt: number): number {
  let h = (x * 374761393 + y * 668265263 + salt * 1442695041) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function sampleMask(mask: Uint8Array, lonDeg: number, y: number): number {
  const normLon = (((lonDeg + 180) % 360) + 360) % 360;
  const col = Math.min(LAND_MASK_WIDTH - 1, Math.floor((normLon / 360) * LAND_MASK_WIDTH));
  const row = Math.max(
    0,
    Math.min(
      LAND_MASK_HEIGHT - 1,
      Math.floor(((MILLER_Y_MAX - y) / (2 * MILLER_Y_MAX)) * LAND_MASK_HEIGHT),
    ),
  );
  return mask[row * LAND_MASK_WIDTH + col] ?? 0;
}

function isCoastline(mask: Uint8Array, lonDeg: number, y: number, dLon: number, dY: number): boolean {
  return (
    sampleMask(mask, lonDeg + dLon, y) === 0 ||
    sampleMask(mask, lonDeg - dLon, y) === 0 ||
    sampleMask(mask, lonDeg, Math.min(MILLER_Y_MAX, y + dY)) === 0 ||
    sampleMask(mask, lonDeg, Math.max(-MILLER_Y_MAX, y - dY)) === 0
  );
}

/**
 * 在地理坐标上构建 Miller 投影点阵：
 * - 粒子锚定在经纬度上，向东循环漂移时顺滑无跳格；
 * - 陆地全部保留并标记海岸线（kind=1.0）与内陆（kind=0.75）；
 * - 海洋按 oceanKeepRatio 稀疏保留（kind=0.0），带微幅坐标抖动。
 */
export function buildParticleField(fit: ViewportFit): ParticleField {
  const mask = decodeLandMask();
  const stepPx = BACKDROP_CONFIG.gridStepPx;

  const cols = Math.max(72, Math.min(420, Math.round(fit.worldWidthPx / stepPx)));
  const dLon = 360 / cols;
  const dY = (2 * Math.PI) / cols;

  // 仅生成可视纬度带（上下各留 2 行缓冲，防止涟漪位移露边）
  const yTop = Math.min(MILLER_Y_MAX, fit.yVisibleTop + dY * 2);
  const yBottom = Math.max(-MILLER_Y_MAX, fit.yVisibleBottom - dY * 2);
  const rows = Math.max(24, Math.ceil((yTop - yBottom) / dY));

  const maxParticles = cols * rows;
  const raw = new Float32Array(maxParticles * 4);
  let count = 0;
  let landCount = 0;
  let oceanCount = 0;

  for (let r = 0; r < rows; r++) {
    const y = yTop - (r + 0.5) * dY;
    if (y < yBottom) break;
    const latDeg = millerYToLatDeg(y);

    for (let c = 0; c < cols; c++) {
      const lonDeg = -180 + (c + 0.5) * dLon;
      const isLand = sampleMask(mask, lonDeg, y) === 1;
      const seed = hash2d(c, r, 1);

      if (isLand) {
        const coast = isCoastline(mask, lonDeg, y, dLon, dY);
        const base = count * 4;
        raw[base] = lonDeg;
        raw[base + 1] = latDeg;
        raw[base + 2] = coast ? 1.0 : 0.75;
        raw[base + 3] = seed;
        count++;
        landCount++;
      } else {
        const keep = hash2d(c, r, 2);
        if (keep < BACKDROP_CONFIG.oceanKeepRatio) {
          const jx = (hash2d(c, r, 3) - 0.5) * dLon * 0.65;
          const jy = (hash2d(c, r, 4) - 0.5) * dY * 0.65;
          const base = count * 4;
          raw[base] = lonDeg + jx;
          raw[base + 1] = millerYToLatDeg(Math.max(-MILLER_Y_MAX, Math.min(MILLER_Y_MAX, y + jy)));
          raw[base + 2] = 0.0;
          raw[base + 3] = seed;
          count++;
          oceanCount++;
        }
      }
    }
  }

  return {
    buffer: raw.subarray(0, count * 4),
    count,
    landCount,
    oceanCount,
  };
}

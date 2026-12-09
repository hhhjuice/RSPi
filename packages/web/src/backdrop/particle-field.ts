import { decodeLandMask, LAND_MASK_HEIGHT, LAND_MASK_WIDTH } from "./land-mask";
import { BACKDROP_CONFIG, DEG2RAD, MILLER_Y_MAX, millerYToLatDeg, type ViewportFit } from "./projection";

export const PARTICLE_STRIDE = 6; // [lonDeg, millerY, ux, uy, uz, kind]
export interface ParticleField { buffer: Float32Array; count: number; landCount: number; oceanCount: number; }

function hash2d(x: number, y: number, salt: number): number {
  let h = (x * 374761393 + y * 668265263 + salt * 1442695041) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function sampleMask(mask: Uint8Array, lon: number, y: number): number {
  const col = Math.min(LAND_MASK_WIDTH - 1, Math.floor(((((lon + 180) % 360) + 360) % 360 / 360) * LAND_MASK_WIDTH));
  const row = Math.max(0, Math.min(LAND_MASK_HEIGHT - 1, Math.floor(((MILLER_Y_MAX - y) / (2 * MILLER_Y_MAX)) * LAND_MASK_HEIGHT)));
  return mask[row * LAND_MASK_WIDTH + col] ?? 0;
}

export function buildParticleField(fit: ViewportFit): ParticleField {
  const mask = decodeLandMask();
  const cols = Math.max(72, Math.min(420, Math.round(fit.worldWidthPx / BACKDROP_CONFIG.gridStepPx)));
  const dLon = 360 / cols, dY = (2 * Math.PI) / cols;
  const yTop = Math.min(MILLER_Y_MAX, fit.yVisibleTop + dY * 2);
  const yBot = Math.max(-MILLER_Y_MAX, fit.yVisibleBottom - dY * 2);
  const rows = Math.max(24, Math.ceil((yTop - yBot) / dY));
  const raw = new Float32Array(cols * rows * PARTICLE_STRIDE);
  let count = 0, landCount = 0, oceanCount = 0;

  const push = (lon: number, y: number, latDeg: number, kind: number) => {
    const lonR = lon * DEG2RAD, latR = latDeg * DEG2RAD, cLat = Math.cos(latR);
    const b = count++ * PARTICLE_STRIDE;
    raw[b] = lon; raw[b + 1] = y; raw[b + 2] = cLat * Math.cos(lonR); raw[b + 3] = cLat * Math.sin(lonR); raw[b + 4] = Math.sin(latR); raw[b + 5] = kind;
  };

  for (let r = 0; r < rows; r++) {
    const y = yTop - (r + 0.5) * dY;
    if (y < yBot) break;
    const latDeg = millerYToLatDeg(y);
    for (let c = 0; c < cols; c++) {
      const lon = -180 + (c + 0.5) * dLon;
      if (sampleMask(mask, lon, y) === 1) {
        const coast = sampleMask(mask, lon + dLon, y) === 0 || sampleMask(mask, lon - dLon, y) === 0 ||
          sampleMask(mask, lon, Math.min(MILLER_Y_MAX, y + dY)) === 0 || sampleMask(mask, lon, Math.max(-MILLER_Y_MAX, y - dY)) === 0;
        push(lon, y, latDeg, coast ? 1.0 : 0.75);
        landCount++;
      } else if (hash2d(c, r, 2) < BACKDROP_CONFIG.oceanKeepRatio) {
        const jLon = lon + (hash2d(c, r, 3) - 0.5) * dLon * 0.65;
        const jY = Math.max(-MILLER_Y_MAX, Math.min(MILLER_Y_MAX, y + (hash2d(c, r, 4) - 0.5) * dY * 0.65));
        push(jLon, jY, millerYToLatDeg(jY), 0.0);
        oceanCount++;
      }
    }
  }
  return { buffer: raw.subarray(0, count * PARTICLE_STRIDE), count, landCount, oceanCount };
}

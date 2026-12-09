export const BACKDROP_CONFIG = {
  driftDegPerSec: 0.25, gridStepPx: 6, oceanKeepRatio: 0.34, maxDpr: 1.5,
  latMinDeg: -75, latMaxDeg: 80, welcomeFpsCap: 60, workspaceFpsCap: 4,
  degradeFpsThreshold: 40, degradeWindowMs: 3000, degradeWindowsRequired: 2,
  solarRefreshMs: 60_000, resizeDebounceMs: 200,
} as const;

export const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
export const MILLER_Y_MAX = 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * (Math.PI / 2)));

export const wrapLonDeg = (lon: number): number => {
  const w = ((((lon + 180) % 360) + 360) % 360) - 180;
  return w === -180 && lon === 180 ? -180 : w;
};

export const latDegToMillerY = (lat: number): number =>
  1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * Math.max(-89.9999, Math.min(89.9999, lat)) * DEG2RAD));

export const millerYToLatDeg = (y: number): number =>
  2.5 * (Math.atan(Math.exp(0.8 * Math.max(-MILLER_Y_MAX, Math.min(MILLER_Y_MAX, y)))) - Math.PI / 4) * RAD2DEG;

export interface ViewportFit {
  width: number; height: number; scale: number; yCenter: number;
  yVisibleTop: number; yVisibleBottom: number; worldWidthPx: number;
}

export function fitCover(width: number, height: number): ViewportFit {
  const w = Math.max(1, width), h = Math.max(1, height);
  const top = latDegToMillerY(BACKDROP_CONFIG.latMaxDeg), bot = latDegToMillerY(BACKDROP_CONFIG.latMinDeg);
  const yCenter = (top + bot) * 0.5;
  const scale = Math.max(w / (2 * Math.PI), h / (top - bot));
  const halfH = (h * 0.5) / scale;
  return {
    width: w, height: h, scale, yCenter,
    yVisibleTop: Math.min(MILLER_Y_MAX, yCenter + halfH),
    yVisibleBottom: Math.max(-MILLER_Y_MAX, yCenter - halfH),
    worldWidthPx: 2 * Math.PI * scale,
  };
}

export const lonLatToScreen = (lon: number, lat: number, fit: ViewportFit, driftDeg = 0): [number, number] => [
  fit.width * 0.5 + wrapLonDeg(lon + driftDeg) * DEG2RAD * fit.scale,
  fit.height * 0.5 - (latDegToMillerY(lat) - fit.yCenter) * fit.scale,
];

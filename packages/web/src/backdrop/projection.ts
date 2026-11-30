import { BACKDROP_CONFIG } from "./config";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Miller 圆柱投影最大纵坐标（对应 ±90° 纬度）。 */
export const MILLER_Y_MAX = 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * (Math.PI / 2)));

/** 经度规范化到 [-180, 180)。 */
export function wrapLonDeg(lonDeg: number): number {
  const wrapped = ((((lonDeg + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 && lonDeg === 180 ? -180 : wrapped;
}

/** 纬度（度）正算到 Miller 投影 y（弧度尺标，北正南负）。 */
export function latDegToMillerY(latDeg: number): number {
  const clamped = Math.max(-89.9999, Math.min(89.9999, latDeg));
  return 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * (clamped * DEG2RAD)));
}

/** Miller 投影 y 反算回纬度（度）。 */
export function millerYToLatDeg(y: number): number {
  const clamped = Math.max(-MILLER_Y_MAX, Math.min(MILLER_Y_MAX, y));
  return 2.5 * (Math.atan(Math.exp(0.8 * clamped)) - Math.PI / 4) * RAD2DEG;
}

/** 经纬度（度）正算到 Miller 平面坐标 [xRad, y]。 */
export function lonLatToMiller(lonDeg: number, latDeg: number): [number, number] {
  return [wrapLonDeg(lonDeg) * DEG2RAD, latDegToMillerY(latDeg)];
}

/** Miller 平面坐标 [xRad, y] 反算回 [lonDeg, latDeg]。 */
export function millerToLonLat(xRad: number, y: number): [number, number] {
  return [wrapLonDeg(xRad * RAD2DEG), millerYToLatDeg(y)];
}

export interface ViewportFit {
  width: number;
  height: number;
  /** 每弧度对应的 CSS 像素数（x、y 同比例，不变形）。 */
  scale: number;
  /** 屏幕垂直中心对应的 Miller y（略偏北半球）。 */
  yCenter: number;
  /** 屏幕可见区域的 Miller y 上边界（北）。 */
  yVisibleTop: number;
  /** 屏幕可见区域的 Miller y 下边界（南）。 */
  yVisibleBottom: number;
  /** 360° 经度对应的总宽度（CSS px）。 */
  worldWidthPx: number;
}

/**
 * 按视口尺寸计算 Miller 投影覆盖映射：
 * - 水平方向保证 360° 可无缝横向平铺且不小于视口宽；
 * - 纵向参考裁切到约 75°S ~ 80°N，略偏北半球且不留黑边。
 */
export function fitCover(width: number, height: number): ViewportFit {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const refTop = latDegToMillerY(BACKDROP_CONFIG.latMaxDeg);
  const refBottom = latDegToMillerY(BACKDROP_CONFIG.latMinDeg);
  const refSpan = refTop - refBottom;
  const yCenter = (refTop + refBottom) * 0.5;

  const scale = Math.max(safeW / (2 * Math.PI), safeH / refSpan);
  const halfH = (safeH * 0.5) / scale;
  const yVisibleTop = Math.min(MILLER_Y_MAX, yCenter + halfH);
  const yVisibleBottom = Math.max(-MILLER_Y_MAX, yCenter - halfH);

  return {
    width: safeW,
    height: safeH,
    scale,
    yCenter,
    yVisibleTop,
    yVisibleBottom,
    worldWidthPx: 2 * Math.PI * scale,
  };
}

/** 经纬度（度）映射到屏幕 CSS 像素坐标 [sx, sy]（左上角为原点）。 */
export function lonLatToScreen(
  lonDeg: number,
  latDeg: number,
  fit: ViewportFit,
  driftDeg = 0,
): [number, number] {
  const lonRad = wrapLonDeg(lonDeg + driftDeg) * DEG2RAD;
  const y = latDegToMillerY(latDeg);
  return [
    fit.width * 0.5 + lonRad * fit.scale,
    fit.height * 0.5 - (y - fit.yCenter) * fit.scale,
  ];
}

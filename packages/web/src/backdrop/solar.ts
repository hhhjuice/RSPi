import { wrapLonDeg } from "./projection";

export interface SubsolarPoint {
  lonDeg: number;
  latDeg: number;
}

const RAD2DEG = 180 / Math.PI;

/**
 * 按给定 UTC 时刻计算太阳直射点经纬度（Spencer 近似，精度约 ±0.3°）。
 * 用于实时昼夜分界线着色。
 */
export function getSubsolarPoint(date: Date = new Date()): SubsolarPoint {
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  const msInDay = 86_400_000;
  const dayOfYear = Math.floor((date.getTime() - yearStart) / msInDay) + 1;

  const utcHours =
    date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const utcMinutes = utcHours * 60;

  // 年内相位角（弧度）
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (utcHours - 12) / 24);

  // 太阳赤纬（弧度）
  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  // 均时差（分钟）
  const eqTimeMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  const latDeg = declRad * RAD2DEG;
  const lonDeg = wrapLonDeg(180 - (utcMinutes + eqTimeMin) / 4);

  return { lonDeg, latDeg };
}

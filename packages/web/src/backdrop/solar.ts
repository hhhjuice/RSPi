import { DEG2RAD, wrapLonDeg } from "./projection";

export interface SubsolarPoint { lonDeg: number; latDeg: number; }
const RAD2DEG = 180 / Math.PI;

export function lonLatToUnitSphere(lonDeg: number, latDeg: number): [number, number, number] {
  const lon = lonDeg * DEG2RAD, lat = latDeg * DEG2RAD, cLat = Math.cos(lat);
  return [cLat * Math.cos(lon), cLat * Math.sin(lon), Math.sin(lat)];
}

export function getSubsolarPoint(date: Date = new Date()): SubsolarPoint {
  const doy = Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  const utcH = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const g = ((2 * Math.PI) / 365) * (doy - 1 + (utcH - 12) / 24);
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const eqMin = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  return { lonDeg: wrapLonDeg(180 - (utcH * 60 + eqMin) / 4), latDeg: decl * RAD2DEG };
}

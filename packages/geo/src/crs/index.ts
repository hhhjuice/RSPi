import { createRequire } from "node:module";
import proj4, { type Converter } from "proj4";

type EpsgLookup = { definition: string } | { issue: "invalid" | "unknown" } | { issue: "unsupported"; reason: string };
export interface CrsMeta { crs: string; geographic: boolean; unit: string }

const require = createRequire(import.meta.url);
const epsgCache = new Map<string, EpsgLookup>(), crsCache = new Map<string, CrsMeta>(), convCache = new Map<string, Converter>(), tfCache = new Map<string, (p: readonly number[]) => number[]>();
export const normalizeEpsg = (crs: string) => (/^epsg:/i.test(crs.trim()) ? "EPSG:" + crs.trim().slice(5).trim() : crs.trim());

export function lookupEpsg(code: string): EpsgLookup {
  const hit = epsgCache.get(code); if (hit) return hit;
  if (!/^[1-9]\d{3,5}$/.test(code)) return { issue: "invalid" };
  let rec: { kind: string; unit?: string; proj4?: string | null };
  try { rec = require(`epsg-index/s/${code}.json`); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return epsgCache.set(code, { issue: "unknown" }), { issue: "unknown" }; throw e; }
  const { kind, unit, proj4: def } = rec;
  const grid = def && /(?:^|\s)\+nadgrids=(\S+)/.exec(def)?.[1].split(",").find((g) => g !== "null" && !g.startsWith("@"));
  const res: EpsgLookup = !def || (kind !== "CRS-GEOGCRS" && kind !== "CRS-PROJCRS") ? { issue: "unsupported", reason: "缺少可用二维投影定义" }
    : kind === "CRS-GEOGCRS" && !/^degree\b/.test(unit ?? "") ? { issue: "unsupported", reason: "当前转换不支持该角度单位" }
    : grid ? { issue: "unsupported", reason: `需要基准转换网格 ${grid}` } : { definition: def };
  return epsgCache.set(code, res), res;
}

export function resolveCrs(raw: string): CrsMeta {
  const crs = normalizeEpsg(raw), hit = crsCache.get(crs); if (hit) return hit;
  if (!proj4.defs(crs)) {
    const res = lookupEpsg(crs.replace(/^EPSG:/, ""));
    if (!("definition" in res)) throw new Error(res.issue === "unsupported" ? res.reason : `缺少 ${raw} 的可用二维投影定义`);
    proj4.defs(crs, res.definition);
  }
  const parsed = proj4.defs(crs), geographic = parsed.projName === "longlat";
  const meta: CrsMeta = { crs, geographic, unit: geographic ? "m" : (parsed.units ?? "投影单位") };
  return crsCache.set(crs, meta), meta;
}

export function getConverter(source: string, target: string): Converter | null {
  const s = resolveCrs(source).crs, t = resolveCrs(target).crs;
  if (s === t) return null;
  const k = `${s}->${t}`, hit = convCache.get(k); if (hit) return hit;
  const conv = proj4(s, t); return convCache.set(k, conv), conv;
}

export function bboxTransform(source: string, target: string): (point: readonly number[]) => number[] {
  const k = `${source}->${target}`, hit = tfCache.get(k); if (hit) return hit;
  const fail = (cause?: unknown) => new Error(`无法将 bbox 从 ${source} 转换到 ${target}。${cause instanceof Error ? `${cause.message}。` : ""}请使用影像原生 CRS 或像素坐标。`, { cause });
  let conv: Converter | null; try { conv = getConverter(source, target); } catch (e) { throw fail(e); }
  const fn = !conv ? (p: readonly number[]) => [p[0], p[1]] : (p: readonly number[]) => { let out: number[]; try { out = conv.forward([p[0], p[1]]); } catch (e) { throw fail(e); } if (!Number.isFinite(out[0]) || !Number.isFinite(out[1])) throw fail(); return out; };
  return tfCache.set(k, fn), fn;
}

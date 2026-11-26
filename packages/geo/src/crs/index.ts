import { createRequire } from "node:module";
import proj4, { type Converter } from "proj4";

interface EpsgDefinition {
  kind: string;
  unit?: string;
  proj4?: string | null;
}

type EpsgLookup =
  | { definition: string }
  | { issue: "invalid" | "unknown" }
  | { issue: "unsupported"; reason: string };

// Load individual records to keep the full EPSG catalog out of each render worker.
const require = createRequire(import.meta.url);

export function lookupEpsg(code: string): EpsgLookup {
  if (!/^[1-9]\d{3,5}$/.test(code)) return { issue: "invalid" };
  let record: EpsgDefinition;
  try {
    record = require(`epsg-index/s/${code}.json`) as EpsgDefinition;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return { issue: "unknown" };
    throw error;
  }
  const { kind, unit, proj4: definition } = record;
  if (!definition || (kind !== "CRS-GEOGCRS" && kind !== "CRS-PROJCRS")) {
    return { issue: "unsupported", reason: "缺少可用二维投影定义" };
  }
  // proj4 interprets geographic points as degrees even if the EPSG record uses gon.
  if (kind === "CRS-GEOGCRS" && !/^degree\b/.test(unit ?? "")) {
    return { issue: "unsupported", reason: "当前转换不支持该角度单位" };
  }
  const grids = /(?:^|\s)\+nadgrids=(\S+)/.exec(definition)?.[1].split(",");
  const requiredGrid = grids?.find(grid => grid !== "null" && !grid.startsWith("@"));
  if (requiredGrid) {
    return { issue: "unsupported", reason: `需要基准转换网格 ${requiredGrid}` };
  }
  return { definition };
}

function registerEpsg(crs: string) {
  if (proj4.defs(crs)) return;
  const result = lookupEpsg(crs.replace(/^EPSG:/, ""));
  if ("definition" in result) {
    proj4.defs(crs, result.definition);
    return;
  }
  throw new Error(result.issue === "unsupported" ? result.reason : `缺少 ${crs} 的可用二维投影定义`);
}

export function bboxTransform(source: string, target: string): (point: number[]) => number[] {
  const failure = (cause?: unknown) => {
    const reason = cause instanceof Error ? `${cause.message}。` : "";
    return new Error(`无法将 bbox 从 ${source} 转换到 ${target}。${reason}请使用影像原生 CRS 或像素坐标。`, { cause });
  };
  let transform: Converter;
  try {
    registerEpsg(source);
    registerEpsg(target);
    if (source === target) return point => [...point];
    transform = proj4(source, target);
  } catch (cause) {
    throw failure(cause);
  }
  return (point) => {
    let projected: number[];
    try {
      projected = transform.forward(point);
    } catch (cause) {
      throw failure(cause);
    }
    if (!projected.every(Number.isFinite)) throw failure();
    return projected;
  };
}

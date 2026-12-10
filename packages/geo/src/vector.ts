import { open } from "node:fs/promises";
import type { GeoAsset } from "@rspi/protocol";
import { area, bbox, buffer, coordEach, feature, featureCollection, length } from "@turf/turf";
import type { FeatureCollection, Geometry, Point, Position } from "geojson";
import jsts from "jsts";
import { getConverter, normalizeEpsg, resolveCrs } from "./crs/index.js";

export interface Space { frame: "projected" | "geographic" | "pixel"; crs: string | null; unit: string }

export function vectorSpace(asset?: GeoAsset, frame = asset?.spatial?.frame, crs: string | null | undefined = asset?.spatial?.crs): Space {
  if (!frame) throw Error("请声明矢量坐标框架 geographic、projected 或 pixel");
  if (frame === "pixel") { if (crs) throw Error("像素框架不能声明地理 CRS"); return { frame, crs: null, unit: "px" }; }
  const raw = crs ?? (frame === "geographic" ? "EPSG:4326" : null), norm = raw ? normalizeEpsg(raw) : null;
  if (!norm || !/^EPSG:\d{4,6}$/.test(norm)) throw Error("需要明确的 EPSG 坐标系");
  let meta; try { meta = resolveCrs(norm); } catch { throw Error("无法读取投影定义 " + norm); }
  if ((frame === "geographic") !== meta.geographic) throw Error("声明的坐标框架与 CRS 不匹配");
  return { frame, crs: meta.crs, unit: meta.unit };
}

const MAX_GEOM_DEPTH = 32;
const GEOM_SPEC: Record<string, [number, number, boolean]> = { Point: [0, 0, false], MultiPoint: [1, 0, false], LineString: [1, 2, false], MultiLineString: [2, 2, false], Polygon: [2, 4, true], MultiPolygon: [3, 4, true] };
function validateGeom(g: Geometry | null | undefined, state: { n: number }, depth = 0) {
  if (!g) return;
  if (depth > MAX_GEOM_DEPTH) throw Error("几何嵌套深度超出上限");
  if (typeof g !== "object" || Array.isArray(g)) throw Error("矢量几何无效");
  if (g.type === "GeometryCollection") { if (!Array.isArray(g.geometries)) throw Error("矢量几何无效"); g.geometries.forEach((c) => validateGeom(c, state, depth + 1)); return; }
  const spec = typeof g.type === "string" && Object.hasOwn(GEOM_SPEC, g.type) ? GEOM_SPEC[g.type] : undefined; if (!spec) throw Error("不支持的 GeoJSON 几何类型");
  const check = (node: unknown, depth: number) => {
    if (!Array.isArray(node)) throw Error("矢量坐标无效");
    if (depth === 0) { if (node.length < 2 || !node.every((v) => typeof v === "number" && Number.isFinite(v))) throw Error("矢量坐标无效"); if (++state.n > 200_000) throw Error("几何超出轻量工具的顶点数上限"); return; }
    if (depth === 1 && spec[1]) { if (spec[2] && !node.length) throw Error("多边形环不能为空"); if (node.length > 0 && node.length < spec[1]) throw Error("矢量几何退化或顶点数不足"); } else if (spec[2] && !node.length) throw Error("多边形缺少环");
    node.forEach((c) => check(c, depth - 1));
    if (depth === 1 && spec[2] && node.length >= 4) { const a = node[0] as Position, b = node[node.length - 1] as Position; if (a[0] !== b[0] || a[1] !== b[1]) throw Error("多边形环必须首尾闭合"); }
  };
  check((g as { coordinates: unknown }).coordinates, spec[0]);
}

export async function readVector(path: string, allowEmpty = false): Promise<FeatureCollection> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > 16 * 1024 ** 2) throw Error("矢量文件超过本地轻量读取上限");
    const json = JSON.parse(await file.readFile("utf8")) as Record<string, unknown> | null;
    if (!json || typeof json !== "object" || Array.isArray(json) || typeof json.type !== "string") throw Error("无效的 GeoJSON 对象");
    if (json.type === "FeatureCollection" && !Array.isArray(json.features)) throw Error("FeatureCollection 缺少有效 features 数组");
    const col: FeatureCollection = json.type === "FeatureCollection" ? (json as unknown as FeatureCollection) : featureCollection([json.type === "Feature" ? (json as unknown as FeatureCollection["features"][number]) : feature(json as unknown as Geometry)]);
    const state = { n: 0 };
    for (const f of col.features) { if (!f || typeof f !== "object") throw Error("无效的 GeoJSON Feature"); validateGeom(f.geometry, state); }
    if (!allowEmpty && !state.n) throw Error("没有可用的几何");
    return col;
  } finally { await file.close(); }
}

export function transformVector(source: FeatureCollection, from: string, to: string): FeatureCollection {
  const conv = getConverter(from, to); if (!conv) return structuredClone(source);
  const pt: [number, number] = [0, 0];
  const proj = (c: Position): Position => { pt[0] = c[0]; pt[1] = c[1]; const o = conv.forward(pt); if (!Number.isFinite(o[0]) || !Number.isFinite(o[1])) throw Error(`无法将坐标从 ${from} 转换到 ${to}`); return c.length > 2 ? [o[0], o[1], ...c.slice(2)] : [o[0], o[1]]; };
  const mapC = (c: unknown): unknown => Array.isArray(c) && typeof c[0] === "number" ? proj(c as Position) : (c as unknown[]).map(mapC);
  const mapG = (g: Geometry): Geometry => g.type === "GeometryCollection" ? { type: "GeometryCollection", geometries: g.geometries.map(mapG) } : ({ type: g.type, coordinates: mapC(g.coordinates) } as Geometry);
  return { type: "FeatureCollection", features: source.features.map((f) => ({ type: "Feature", id: f.id, properties: f.properties ? { ...f.properties } : f.properties, geometry: f.geometry ? mapG(f.geometry) : f.geometry })) };
}

function geographicData(data: FeatureCollection, space: Space) {
  const out = space.crs === "EPSG:4326" ? data : transformVector(data, space.crs!, "EPSG:4326");
  coordEach(out, ([x, y]) => { if (Math.abs(x) > 180 || Math.abs(y) > 90) throw Error("坐标超出经纬度范围，请核对声明的 CRS"); });
  return out;
}

const reader = new jsts.io.GeoJSONReader(), writer = new jsts.io.GeoJSONWriter();
const planar = (data: FeatureCollection) => { const g = data.features.map((f) => f.geometry).filter((x): x is Geometry => Boolean(x)); return reader.read(g.length === 1 ? g[0] : { type: "GeometryCollection", geometries: g }); };

export function measureVector(data: FeatureCollection, space: Space) {
  const geo = space.frame === "geographic" ? geographicData(data, space) : undefined, shape = planar(data), c = (writer.write(shape.getCentroid()) as Point).coordinates;
  return { ...space, area: geo ? area(geo) : shape.getArea(), length: geo ? length(geo, { units: "meters" }) : shape.getLength(), areaUnit: space.unit + "²", bbox: bbox(data, { recompute: true }), centroid: c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? c : null };
}

const R_EARTH = 6371008.8, DEG = Math.PI / 180;
function pushUnit(out: number[], lon: number, lat: number) {
  const la = lat * DEG, lo = lon * DEG, c = Math.cos(la);
  out.push(c * Math.cos(lo), c * Math.sin(lo), Math.sin(la));
}
function pushSeg(out: number[], lon1: number, lat1: number, lon2: number, lat2: number) {
  const la1 = lat1 * DEG, lo1 = lon1 * DEG, c1 = Math.cos(la1), ax = c1 * Math.cos(lo1), ay = c1 * Math.sin(lo1), az = Math.sin(la1);
  const la2 = lat2 * DEG, lo2 = lon2 * DEG, c2 = Math.cos(la2), bx = c2 * Math.cos(lo2), by = c2 * Math.sin(lo2), bz = Math.sin(la2);
  let mx = ax + bx, my = ay + by, mz = az + bz, r = 2;
  const mLen = Math.hypot(mx, my, mz);
  if (mLen > 1e-12) { mx /= mLen; my /= mLen; mz /= mLen; r = Math.hypot(ax - mx, ay - my, az - mz) + 1e-12; } else { mx = 0; my = 0; mz = 0; }
  const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx, nLen = Math.hypot(nx, ny, nz), hasN = nLen > 1e-12 ? 1 : 0, inv = hasN ? 1 / nLen : 0;
  const hnx = nx * inv, hny = ny * inv, hnz = nz * inv;
  out.push(ax, ay, az, bx, by, bz, mx, my, mz, r, hnx, hny, hnz, hny * az - hnz * ay, hnz * ax - hnx * az, hnx * ay - hny * ax, by * hnz - bz * hny, bz * hnx - bx * hnz, bx * hny - by * hnx, hasN);
}
function extractPtsAndSegs(fc: FeatureCollection) {
  const pts: number[] = [], iso: number[] = [], segs: number[] = [];
  const walk = (node: unknown, isLine: boolean) => {
    if (!Array.isArray(node) || !node.length) return;
    if (typeof node[0] === "number") { pushUnit(pts, node[0], node[1]); pushUnit(iso, node[0], node[1]); return; }
    if (Array.isArray(node[0]) && typeof node[0][0] === "number") {
      const isolated = !isLine || node.length < 2;
      for (let i = 0; i < node.length; i++) {
        pushUnit(pts, node[i][0], node[i][1]);
        if (isolated) pushUnit(iso, node[i][0], node[i][1]);
        else if (i > 0) pushSeg(segs, node[i - 1][0], node[i - 1][1], node[i][0], node[i][1]);
      }
      return;
    }
    node.forEach((c) => walk(c, isLine));
  };
  const visit = (g: Geometry | null) => g && (g.type === "GeometryCollection" ? g.geometries.forEach(visit) : walk(g.coordinates, g.type !== "Point" && g.type !== "MultiPoint"));
  for (const f of fc.features) visit(f.geometry);
  return { pts: new Float64Array(pts), iso: new Float64Array(iso), segs: new Float64Array(segs) };
}

function geodesicDistance(a: FeatureCollection, b: FeatureCollection) {
  const A = extractPtsAndSegs(a), B = extractPtsAndSegs(b), nA = A.pts.length / 3, nB = B.pts.length / 3;
  if (nA * (nB + B.segs.length / 20) > 2_000_000 || nB * (nA + A.segs.length / 20) > 2_000_000) throw Error("距离计算超出轻量工具的上限");
  if (!nA || !nB) return Infinity;
  let cBest = Math.hypot(A.pts[0] - B.pts[0], A.pts[1] - B.pts[1], A.pts[2] - B.pts[2]), cBest2 = cBest * cBest;
  const scan = (pts: Float64Array, iso: Float64Array, segs: Float64Array) => {
    for (let i = 0; i < pts.length; i += 3) {
      if (cBest === 0) return;
      const px = pts[i], py = pts[i + 1], pz = pts[i + 2];
      for (let j = 0; j < segs.length; j += 20) {
        const lim = cBest + segs[j + 9], dmx = px - segs[j + 6], dmy = py - segs[j + 7], dmz = pz - segs[j + 8];
        if (Math.abs(dmx) >= lim || Math.abs(dmy) >= lim || Math.abs(dmz) >= lim || dmx * dmx + dmy * dmy + dmz * dmz >= lim * lim) continue;
        if (segs[j + 19] && segs[j + 13] * px + segs[j + 14] * py + segs[j + 15] * pz >= 0 && segs[j + 16] * px + segs[j + 17] * py + segs[j + 18] * pz >= 0) {
          const c = 2 * Math.sin(0.5 * Math.asin(Math.min(1, Math.abs(px * segs[j + 10] + py * segs[j + 11] + pz * segs[j + 12]))));
          if (c < cBest) { cBest = c; cBest2 = c * c; }
        } else {
          const dax = px - segs[j], day = py - segs[j + 1], daz = pz - segs[j + 2], dbx = px - segs[j + 3], dby = py - segs[j + 4], dbz = pz - segs[j + 5];
          const d2 = Math.min(dax * dax + day * day + daz * daz, dbx * dbx + dby * dby + dbz * dbz);
          if (d2 < cBest2) { cBest2 = d2; cBest = Math.sqrt(d2); }
        }
      }
      for (let j = 0; j < iso.length; j += 3) {
        const dx = px - iso[j], dy = py - iso[j + 1], dz = pz - iso[j + 2];
        if (Math.abs(dx) >= cBest || Math.abs(dy) >= cBest || Math.abs(dz) >= cBest) continue;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < cBest2) { cBest2 = d2; cBest = Math.sqrt(d2); }
      }
    }
  };
  scan(A.pts, B.iso, B.segs); scan(B.pts, A.iso, A.segs);
  return 2 * R_EARTH * Math.asin(Math.min(1, cBest * 0.5));
}

export type RelateOp = "intersects" | "contains" | "within" | "distance" | "buffer";
export function relateVector(op: RelateOp, a: FeatureCollection, space: Space, b?: FeatureCollection, radius?: number) {
  const geo = space.frame === "geographic", source = geo ? geographicData(a, space) : a;
  if (op === "buffer") { if (radius === undefined || !Number.isFinite(radius) || radius <= 0) throw Error("缓冲距离必须大于零"); return geo ? { geometry: buffer(source, radius, { units: "meters" }), frame: "geographic", crs: "EPSG:4326", unit: "m" } : { geometry: writer.write(planar(source).union().buffer(radius)), ...space }; }
  if (!b) throw Error("二元关系需要第二个矢量");
  const target = geo ? geographicData(b, space) : b, left = planar(source).union(), right = planar(target).union();
  return { op, value: op === "distance" ? (geo ? (left.intersects(right) ? 0 : geodesicDistance(source, target)) : left.distance(right)) : left[op](right), ...space };
}

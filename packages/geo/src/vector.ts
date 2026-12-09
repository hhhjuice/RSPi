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

const GEOM_SPEC: Record<string, [number, number, boolean]> = { Point: [0, 0, false], MultiPoint: [1, 0, false], LineString: [1, 2, false], MultiLineString: [2, 2, false], Polygon: [2, 4, true], MultiPolygon: [3, 4, true] };
function validateGeom(g: Geometry | null | undefined, state: { n: number }) {
  if (!g) return;
  if (g.type === "GeometryCollection") { if (!Array.isArray(g.geometries)) throw Error("矢量几何无效"); g.geometries.forEach((c) => validateGeom(c, state)); return; }
  const spec = GEOM_SPEC[g.type]; if (!spec) throw Error("不支持的 GeoJSON 几何类型");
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
const haversine = (x1: number, y1: number, x2: number, y2: number) => { const dLat = (y2 - y1) * DEG, dLon = (x2 - x1) * DEG, a = Math.sin(dLat * 0.5) ** 2 + Math.cos(y1 * DEG) * Math.cos(y2 * DEG) * Math.sin(dLon * 0.5) ** 2; return 2 * R_EARTH * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a))); };
function extractPtsAndSegs(fc: FeatureCollection) {
  const pts: number[] = [], segs: number[] = [];
  const walk = (node: unknown, isLine: boolean) => {
    if (!Array.isArray(node) || !node.length) return;
    if (typeof node[0] === "number") { pts.push(node[0], node[1]); return; }
    if (Array.isArray(node[0]) && typeof node[0][0] === "number") { for (let i = 0; i < node.length; i++) { pts.push(node[i][0], node[i][1]); if (isLine && i > 0) segs.push(node[i - 1][0], node[i - 1][1], node[i][0], node[i][1]); } return; }
    node.forEach((c) => walk(c, isLine));
  };
  const visit = (g: Geometry | null) => g && (g.type === "GeometryCollection" ? g.geometries.forEach(visit) : walk(g.coordinates, g.type !== "Point" && g.type !== "MultiPoint"));
  for (const f of fc.features) visit(f.geometry);
  return { pts: new Float64Array(pts), segs: new Float64Array(segs) };
}

function geodesicDistance(a: FeatureCollection, b: FeatureCollection) {
  const A = extractPtsAndSegs(a), B = extractPtsAndSegs(b), nA = A.pts.length >> 1, nB = B.pts.length >> 1;
  if (nA * (nB + (B.segs.length >> 2)) > 2_000_000 || nB * (nA + (A.segs.length >> 2)) > 2_000_000) throw Error("距离计算超出轻量工具的上限");
  let best = nA && nB ? haversine(A.pts[0], A.pts[1], B.pts[0], B.pts[1]) : Infinity;
  const scan = (pts: Float64Array, oPts: Float64Array, segs: Float64Array) => {
    for (let i = 0; i < pts.length; i += 2) {
      const px = pts[i], py = pts[i + 1], cosP = Math.cos(py * DEG), dLat = best / 111320, dLon = best / (111320 * Math.max(0.01, cosP * 0.98));
      for (let j = 0; j < segs.length; j += 4) {
        const x1 = segs[j], y1 = segs[j + 1], x2 = segs[j + 2], y2 = segs[j + 3];
        if (px < (x1 < x2 ? x1 : x2) - dLon || px > (x1 > x2 ? x1 : x2) + dLon || py < (y1 < y2 ? y1 : y2) - dLat || py > (y1 > y2 ? y1 : y2) + dLat) continue;
        const dx = (x2 - x1) * cosP, dy = y2 - y1, len2 = dx * dx + dy * dy, t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * cosP * dx + (py - y1) * dy) / len2));
        const d = haversine(px, py, x1 + t * (x2 - x1), y1 + t * (y2 - y1)); if (d < best) best = d;
      }
      if (!segs.length) for (let j = 0; j < oPts.length; j += 2) if (Math.abs(px - oPts[j]) <= dLon && Math.abs(py - oPts[j + 1]) <= dLat) { const d = haversine(px, py, oPts[j], oPts[j + 1]); if (d < best) best = d; }
    }
  };
  scan(A.pts, B.pts, B.segs); scan(B.pts, A.pts, A.segs); return best;
}

export type RelateOp = "intersects" | "contains" | "within" | "distance" | "buffer";
export function relateVector(op: RelateOp, a: FeatureCollection, space: Space, b?: FeatureCollection, radius?: number) {
  const geo = space.frame === "geographic", source = geo ? geographicData(a, space) : a;
  if (op === "buffer") { if (radius === undefined || !Number.isFinite(radius) || radius <= 0) throw Error("缓冲距离必须大于零"); return geo ? { geometry: buffer(source, radius, { units: "meters" }), frame: "geographic", crs: "EPSG:4326", unit: "m" } : { geometry: writer.write(planar(source).union().buffer(radius)), ...space }; }
  if (!b) throw Error("二元关系需要第二个矢量");
  const target = geo ? geographicData(b, space) : b, left = planar(source).union(), right = planar(target).union();
  return { op, value: op === "distance" ? (geo ? (left.intersects(right) ? 0 : geodesicDistance(source, target)) : left.distance(right)) : left[op](right), ...space };
}

import { open } from "node:fs/promises";
import type { GeoAsset } from "@rspi/protocol";
import {
  area,
  bbox,
  buffer,
  coordEach,
  distance,
  feature,
  featureCollection,
  length,
  pointToLineDistance,
  segmentEach,
} from "@turf/turf";
import type { Feature, FeatureCollection, Geometry, Point, Position } from "geojson";
import jsts from "jsts";
import proj4 from "proj4";
import { bboxTransform, lookupEpsg } from "./crs/index.js";

type Frame = "projected" | "geographic" | "pixel";
export interface Space {
  frame: Frame;
  crs: string | null;
  unit: string;
}
export function vectorSpace(
  asset?: GeoAsset,
  frame = asset?.spatial?.frame,
  crs: string | null | undefined = asset?.spatial?.crs,
): Space {
  if (!frame) throw Error("请声明矢量坐标框架 geographic、projected 或 pixel");
  if (frame === "pixel") {
    if (crs) throw Error("像素框架不能声明地理 CRS");
    return { frame, crs: null, unit: "px" };
  }
  crs ??= frame === "geographic" ? "EPSG:4326" : null;
  if (!crs || !/^EPSG:\d{4,6}$/.test(crs)) throw Error("需要明确的 EPSG 坐标系");
  const definition = lookupEpsg(crs.slice(5));
  if (!("definition" in definition)) throw Error("无法读取投影定义 " + crs);
  proj4.defs(crs, definition.definition);
  const parsed = proj4.defs(crs);
  const geographic = parsed.projName === "longlat";
  if ((frame === "geographic") !== geographic) throw Error("声明的坐标框架与 CRS 不匹配");
  return { frame, crs, unit: geographic ? "m" : (parsed.units ?? "投影单位") };
}

export async function readVector(path: string): Promise<FeatureCollection> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > 16 * 1024 ** 2) throw Error("矢量文件超过本地轻量读取上限");
    const json = JSON.parse(await file.readFile("utf8"));
    const collection: FeatureCollection =
      json.type === "FeatureCollection"
        ? json
        : featureCollection([json.type === "Feature" ? json : feature(json)]);
    let vertices = 0;
    coordEach(collection, (p) => {
      if (p.length < 2 || !p.every(Number.isFinite)) throw Error("矢量坐标无效");
      if (++vertices > 200_000) throw Error("几何超出轻量工具的顶点数上限");
    });
    if (!vertices) throw Error("没有可用的几何");
    return collection;
  } finally {
    await file.close();
  }
}

export function transformVector(source: FeatureCollection, from: string, to: string) {
  const result = structuredClone(source);
  const transform = bboxTransform(from, to);
  coordEach(result, (coordinate) => {
    [coordinate[0], coordinate[1]] = transform(coordinate.slice(0, 2));
  });
  return result;
}
function geographicData(data: FeatureCollection, space: Space) {
  const out = space.crs === "EPSG:4326" ? data : transformVector(data, space.crs!, "EPSG:4326");
  coordEach(out, ([x, y]) => {
    if (Math.abs(x) > 180 || Math.abs(y) > 90) throw Error("坐标超出经纬度范围，请核对声明的 CRS");
  });
  return out;
}

const reader = new jsts.io.GeoJSONReader();
const writer = new jsts.io.GeoJSONWriter();

function planar(data: FeatureCollection) {
  const geometries = data.features.map((f) => f.geometry).filter(Boolean);
  return reader.read(geometries.length === 1 ? geometries[0] : { type: "GeometryCollection", geometries });
}

export function measureVector(data: FeatureCollection, space: Space) {
  const geo = space.frame === "geographic" ? geographicData(data, space) : undefined;
  const shape = planar(data);
  return {
    ...space,
    area: geo ? area(geo) : shape.getArea(),
    length: geo ? length(geo, { units: "meters" }) : shape.getLength(),
    areaUnit: space.unit + "²",
    bbox: bbox(data, { recompute: true }),
    centroid: (writer.write(shape.getCentroid()) as Point).coordinates,
  };
}

type Relate = "intersects" | "contains" | "within" | "distance" | "buffer";
function geodesicDistance(a: FeatureCollection, b: FeatureCollection) {
  let best = Infinity;
  function edges(source: FeatureCollection, target: FeatureCollection) {
    const points: Position[] = [];
    coordEach(
      source,
      (p) => {
        points.push(p);
      },
      true,
    );
    const segments: Feature<import("geojson").LineString>[] = [];
    segmentEach(target, (seg) => {
      if (seg) segments.push(seg);
    });
    const vertices: Position[] = [];
    coordEach(
      target,
      (p) => {
        vertices.push(p);
      },
      true,
    );
    if (points.length * (vertices.length + segments.length) > 2_000_000)
      throw Error("距离计算超出轻量工具的上限");
    for (const p of points) {
      for (const s of segments) best = Math.min(best, pointToLineDistance(p, s, { units: "meters" }));
      for (const q of vertices) best = Math.min(best, distance(p, q, { units: "meters" }));
    }
  }
  edges(a, b);
  edges(b, a);
  return best;
}

export function relateVector(
  op: Relate,
  a: FeatureCollection,
  space: Space,
  b?: FeatureCollection,
  radius?: number,
) {
  const geo = space.frame === "geographic";
  const source = geo ? geographicData(a, space) : a;
  const left = planar(source).union();
  if (op === "buffer") {
    if (radius === undefined || !Number.isFinite(radius) || radius <= 0) throw Error("缓冲距离必须大于零");
    if (geo)
      return {
        geometry: buffer(source, radius, { units: "meters" }),
        frame: "geographic",
        crs: "EPSG:4326",
        unit: "m",
      };
    return { geometry: writer.write(left.buffer(radius)), ...space };
  }
  if (!b) throw Error("二元关系需要第二个矢量");
  const target = geo ? geographicData(b, space) : b;
  const right = planar(target).union();
  const value =
    op === "distance"
      ? geo
        ? left.intersects(right)
          ? 0
          : geodesicDistance(source, target)
        : left.distance(right)
      : left[op](right);
  return { op, value, ...space };
}

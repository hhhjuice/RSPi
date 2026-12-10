import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAsset, upsertAsset } from "@rspi/core";
import { fromArrayBuffer, writeArrayBuffer } from "geotiff";
import { afterEach, beforeEach, expect, it } from "vitest";
import geo from "./extension.js";
import { writeIndex } from "./raster.js";

let cwd: string, ctx: ExtensionToolContext;
const registry = new Map<string, ToolDefinition>(), entries: unknown[] = [];
const call = (name: string, params: Record<string, unknown>) => registry.get(name)!.execute("call-1", params, undefined, undefined, ctx);
const rectPoly = (x0: number, y0: number, x1: number, y1: number) => ({ type: "Polygon", coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] });
function pngData(buf: Buffer) {
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20), idat: Buffer[] = [];
  for (let o = 8; o < buf.length; ) { const len = buf.readUInt32BE(o), t = buf.toString("ascii", o + 4, o + 8); if (t === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len)); o += 12 + len; }
  const raw = inflateSync(Buffer.concat(idat)), data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) data.set(raw.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  return { width, height, data };
}
async function tif() {
  const values = new Uint16Array([10, 30, 0, 0, 50, 100, 90, 30, 10, 30, 30, 20, 30, 20, 10, 30]);
  await writeFile(join(cwd, "scene.tif"), new Uint8Array(writeArrayBuffer(values, { width: 4, height: 2, GDAL_NODATA: "0", ModelPixelScale: [10, 10, 0], ModelTiepoint: [0, 0, 0, 500000, 100000, 0], ProjectedCSTypeGeoKey: 32632, GTModelTypeGeoKey: 1 })));
}
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-geo-tools-")); entries.length = 0;
  ctx = { cwd, isProjectTrusted: () => false, model: { input: ["image"] }, sessionManager: { getBranch: () => [...entries] } } as unknown as ExtensionToolContext;
  geo({ registerTool: (t: ToolDefinition) => registry.set(t.name, t), appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) } as unknown as ExtensionAPI);
});
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

it("runs inspect, view crop, ledger, reversible view<->CRS coords, overlays, vision fallback, and display_only guard", async () => {
  await tif();
  const inspected = await call("geo_inspect", { asset: "scene.tif" });
  expect(inspected.details).toMatchObject({ kind: "raster", spatial: { crs: "EPSG:32632", bbox: [500000, 99980, 500040, 100000] }, spectral: { dtype: "uint16", bandCount: 2 } });
  const orig = JSON.parse(inspected.content[0].type === "text" ? inspected.content[0].text : "");
  const view = await call("geo_view", { asset: orig.assetId, mode: "window", window: [1, 0, 2, 2], maxSize: 1 });
  const { viewId, path } = view.details as { viewId: string; path: string };
  expect(pngData(await readFile(join(cwd, path))).width).toBe(1);
  expect(view.content[1]?.type).toBe("image");
  expect(getAsset(cwd, viewId)).toMatchObject({ kind: "image", dataRole: "display_only", spatial: { parentTransform: { parentId: orig.assetId } } });
  expect(JSON.parse(await readFile(join(cwd, path.replace(".png", ".json")), "utf8"))).toMatchObject({ viewId, pixelWindow: [1, 0, 2, 2] });
  expect((await call("geo_coords", { viewId, point: [0.5, 0.5], from: "view", to: "EPSG:32632" })).details).toMatchObject({ point: [500020, 99990] });
  expect((await call("geo_coords", { viewId, point: [500020, 99990], from: "EPSG:32632", to: "view" })).details).toMatchObject({ point: [0.5, 0.5] });
  await expect(call("geo_band_stats", { asset: path })).rejects.toThrow(/display_only/);
  expect(entries.filter((e) => (e as { customType: string }).customType === "rspi-asset")).toHaveLength(2);

  // Vector overlay clipping onto raster window
  await writeFile(join(cwd, "marker.geojson"), JSON.stringify({ type: "Point", coordinates: [500025, 99995] }));
  const marker = upsertAsset(cwd, { kind: "vector", localPath: "marker.geojson", spatial: { frame: "projected", crs: "EPSG:32632" } });
  const ov = await call("geo_view", { asset: "scene.tif", mode: "window", window: [1, 0, 3, 2], overlays: [{ asset: marker.assetId, style: { color: "#ff0000", opacity: 1 } }] });
  expect(Array.from(pngData(await readFile(join(cwd, (ov.details as { path: string }).path))).data.subarray(4, 8))).toEqual([255, 0, 0, 255]);

  // Vision model fallback when primary model lacks image input + categorical legend
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ roles: { vision: "vision/model" } }));
  Object.assign(ctx, {
    isProjectTrusted: () => true, model: { input: ["text"] },
    modelRegistry: { find: () => ({ input: ["image"] }), streamSimple: (_m: unknown, req: { messages: Array<{ content: Array<{ type: string }> }> }) => { expect(req.messages[0].content[1].type).toBe("image"); return { result: async () => ({ content: [{ type: "text", text: "场景中可见亮暗交界。" }] }) }; } },
  });
  const vis = await call("geo_view", { asset: "scene.tif", mode: "overview", stretch: "categorical" });
  expect(vis.details).toMatchObject({ legend: expect.any(Array), description: "场景中可见亮暗交界。" });
  expect(vis.content.every((c) => c.type === "text")).toBe(true);
});

it("computes all 6 spectral indices, guards EVI singularities/Float64 overflow/limits, and preserves pixel-frame crop origin", async () => {
  await tif();
  const out = await call("geo_index", { asset: "scene.tif", index: "NDVI", bands: [2, 1], window: [0, 0, 2, 1], threshold: 0.3 });
  expect(out.details).toMatchObject({ statistics: { count: 1, mean: 0.5 }, countAbove: 1, areaAbove: 100, areaUnit: "m²", asset: { spatial: { width: 2, height: 1, bbox: [500000, 99990, 500020, 100000] }, spectral: { dtype: "float32" } } });
  const asset = (out.details as { asset: { assetId: string; localPath: string } }).asset;
  expect((await call("geo_band_stats", { asset: asset.assetId })).details).toMatchObject({ bands: [{ count: 1, min: 0.5, max: 0.5 }] });
  // Verify TIFF 6.0 inline GDAL_NODATA tag ("nan\0") via raw geotiff reader + writeIndex dimension guard
  const idxBuf = await readFile(join(cwd, asset.localPath));
  const idxTiff = await fromArrayBuffer(idxBuf.buffer.slice(idxBuf.byteOffset, idxBuf.byteOffset + idxBuf.byteLength));
  const idxImg = await idxTiff.getImage();
  expect(idxImg.getFileDirectory().getValue("GDAL_NODATA")).toBe("nan\0");
  expect(Number.isNaN(idxImg.getGDALNoData())).toBe(true);
  expect(() => writeIndex(new Float32Array(2), { width: 0, height: 1, pixelWindow: [0, 0, 0, 1], bbox: [0, 0, 1, 1], crs: null, frame: "pixel" })).toThrow();
  expect(() => writeIndex(new Float32Array(3), { width: 2, height: 2, pixelWindow: [0, 0, 2, 2], bbox: [0, 0, 2, 2], crs: null, frame: "pixel" })).toThrow();

  // Remaining 5 indices + EVI near-zero denominator singularity guard
  await writeFile(join(cwd, "tri.tif"), new Uint8Array(writeArrayBuffer(new Uint16Array([100, 50, 20, 200, 100, 40, 300, 150, 60, 400, 200, 80]), { width: 2, height: 2, ModelPixelScale: [10, 10, 0], ModelTiepoint: [0, 0, 0, 500000, 100000, 0], ProjectedCSTypeGeoKey: 32632, GTModelTypeGeoKey: 1 })));
  for (const [index, bands] of [["NDWI", [2, 1]], ["MNDWI", [2, 3]], ["NDBI", [3, 1]], ["SAVI", [1, 2]], ["EVI", [1, 2, 3]]] as const) {
    expect(((await call("geo_index", { asset: "tri.tif", index, bands: [...bands], scale: 1000 })).details as { statistics: { count: number } }).statistics.count).toBe(4);
  }
  await writeFile(join(cwd, "evi-sing.tif"), new Uint8Array(writeArrayBuffer(new Float32Array([0.4, 0.1, 0.05, 0.06, 0.05, 0.18133333]), { width: 2, height: 1, SampleFormat: [3, 3, 3], BitsPerSample: [32, 32, 32], ProjectedCSTypeGeoKey: 32650, GTModelTypeGeoKey: 1, ModelTiepoint: [0, 0, 0, 500000, 4400000, 0], ModelPixelScale: [10, 10, 0] })));
  expect(((await call("geo_index", { asset: "evi-sing.tif", index: "EVI", bands: [1, 2, 3] })).details as { statistics: { count: number; max: number } }).statistics).toMatchObject({ count: 1, max: expect.closeTo(0.4615, 3) });

  // Pixel-frame crop origin preserved + wide Float64 histogram overflow guard + geoIndexMaxPixels limit
  await writeFile(join(cwd, "px.tif"), new Uint8Array(writeArrayBuffer(new Uint16Array(32).fill(100).map((v, i) => (i & 1 ? 200 : v)), { width: 4, height: 4, ProjectedCSTypeGeoKey: 32767 })));
  expect((await call("geo_index", { asset: "px.tif", index: "NDVI", bands: [2, 1], window: [2, 2, 2, 2] })).details).toMatchObject({ asset: { spatial: { bbox: [2, 2, 4, 4] } } });
  await writeFile(join(cwd, "f64.tif"), new Uint8Array(writeArrayBuffer(new Float64Array([-1e308, 0, 1, 1e308]), { width: 2, height: 2, SampleFormat: [3], BitsPerSample: [64] })));
  const f64Band = ((await call("geo_band_stats", { asset: "f64.tif" })).details as { bands: Array<{ count: number; histogram: number[] }> }).bands[0];
  expect(f64Band.histogram.reduce((a, b) => a + b, 0)).toBe(f64Band.count);
  await mkdir(join(cwd, ".pi"), { recursive: true }); await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ limits: { geoIndexMaxPixels: 2 } }));
  Object.assign(ctx, { isProjectTrusted: () => true });
  await expect(call("geo_index", { asset: "scene.tif", index: "NDVI", bands: [2, 1] })).rejects.toThrow(/^运算超过像元上限，请缩小窗口或指定 maxSize$/);
});

it("enforces vector CRS/display_only/strict-GeoJSON guards, AOI clipping, vector measure/relate/io, and auto-inspect coords", async () => {
  await tif();
  await writeFile(join(cwd, "roi.geojson"), JSON.stringify(rectPoly(0, 0, 3, 4)));
  await expect(call("geo_vector_measure", { asset: "roi.geojson" })).rejects.toThrow(/声明/);
  for (const frame of ["pixel", "projected"] as const) {
    const args = { asset: "roi.geojson", frame, ...(frame === "projected" ? { crs: "EPSG:32632" } : {}) };
    expect((await call("geo_vector_measure", args)).details).toMatchObject({ area: 12, length: 14, unit: frame === "pixel" ? "px" : "m", centroid: [1.5, 2] });
    expect((await call("geo_vector_relate", { ...args, op: "intersects", other: "roi.geojson" })).details).toMatchObject({ value: true });
  }
  expect((await call("geo_vector_measure", { asset: "roi.geojson", frame: "geographic", crs: "epsg:4326" })).details).toMatchObject({ unit: "m", area: expect.any(Number) });
  await expect(call("geo_vector_measure", { asset: "roi.geojson", frame: "projected", crs: "EPSG:4326" })).rejects.toThrow(/不匹配/);

  // Cross-file relate, pixelSize, geodesic, contains/within/buffer, geodesic distance
  await writeFile(join(cwd, "p1.geojson"), JSON.stringify({ type: "Point", coordinates: [500000, 0] }));
  await writeFile(join(cwd, "p2.geojson"), JSON.stringify({ type: "Point", coordinates: [9, 0] }));
  const a1 = upsertAsset(cwd, { kind: "vector", localPath: "p1.geojson", spatial: { frame: "projected", crs: "EPSG:32632" } });
  await expect(call("geo_vector_relate", { asset: a1.assetId, other: "p2.geojson", op: "distance" })).rejects.toThrow(/第二个矢量/);
  expect((await call("geo_vector_relate", { asset: a1.assetId, other: "p2.geojson", op: "distance", otherFrame: "geographic", otherCrs: "EPSG:4326" })).details).toMatchObject({ value: expect.closeTo(0, 4), unit: "m" });
  await expect(call("geo_vector_relate", { asset: a1.assetId, other: "p2.geojson", op: "distance", otherFrame: "pixel" })).rejects.toThrow(/不能直接比较/);
  upsertAsset(cwd, { kind: "vector", localPath: "p2.geojson", spatial: { frame: "geographic", crs: "EPSG:4326" } });
  expect((await call("geo_vector_relate", { asset: a1.assetId, other: "p2.geojson", op: "distance" })).details).toMatchObject({ value: expect.closeTo(0, 4) });
  await writeFile(join(cwd, "box.geojson"), JSON.stringify(rectPoly(500000, 99980, 500020, 100000)));
  await writeFile(join(cwd, "in.geojson"), JSON.stringify({ type: "Point", coordinates: [500010, 99990] }));
  expect((await call("geo_vector_measure", { asset: "box.geojson", frame: "pixel", pixelSize: [2, 3] })).details).toMatchObject({ areaM2: 2400 });
  expect((await call("geo_vector_measure", { asset: "box.geojson", frame: "projected", crs: "EPSG:32632", geodesic: true })).details).toMatchObject({ areaM2: expect.any(Number), lengthM: expect.any(Number) });
  expect((await call("geo_vector_relate", { asset: "box.geojson", other: "in.geojson", op: "contains", frame: "projected", crs: "EPSG:32632", otherFrame: "projected", otherCrs: "EPSG:32632" })).details).toMatchObject({ value: true });
  expect((await call("geo_vector_relate", { asset: "in.geojson", other: "box.geojson", op: "within", frame: "projected", crs: "EPSG:32632", otherFrame: "projected", otherCrs: "EPSG:32632" })).details).toMatchObject({ value: true });
  expect((await call("geo_vector_relate", { asset: "in.geojson", op: "buffer", radius: 10, frame: "projected", crs: "EPSG:32632" })).details).toMatchObject({ geometry: { type: "Polygon" }, unit: "m" });

  // geo_vector_io filter + write (including empty result readable), AOI band_stats (same/cross CRS, display_only/non-poly/mismatch)
  await writeFile(join(cwd, "parcels.geojson"), JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: { kind: "water", name: "lake" }, geometry: rectPoly(500000, 99980, 500020, 100000) }, { type: "Feature", properties: { kind: "urban", name: "road" }, geometry: { type: "Point", coordinates: [500030, 99990] } }] }));
  expect((await call("geo_vector_io", { asset: "parcels.geojson", filter: { field: "kind", equals: "water" } })).details).toMatchObject({ count: 1, fields: ["kind", "name"], sample: [{ kind: "water", name: "lake" }] });
  const wIo = await call("geo_vector_io", { asset: "parcels.geojson", filter: { field: "kind", equals: "water" }, write: true, frame: "projected", crs: "EPSG:32632" });
  const waterId = (wIo.details as { asset: { assetId: string } }).asset.assetId;
  expect((await call("geo_band_stats", { asset: "scene.tif", bands: [1], aoi: waterId })).details).toMatchObject({ bands: [{ band: 1, count: 3 }] });
  const emptyIo = await call("geo_vector_io", { asset: "parcels.geojson", filter: { field: "kind", equals: "none" }, write: true, frame: "projected", crs: "EPSG:32632" });
  expect((await call("geo_vector_io", { asset: (emptyIo.details as { asset: { assetId: string } }).asset.assetId })).details).toMatchObject({ count: 0 });
  await writeFile(join(cwd, "wgs.geojson"), JSON.stringify(rectPoly(8.9999, 0.9044, 9.0002, 0.9047)));
  const wgsAoi = upsertAsset(cwd, { kind: "vector", localPath: "wgs.geojson", spatial: { frame: "geographic", crs: "EPSG:4326" } });
  expect(((await call("geo_band_stats", { asset: "scene.tif", bands: [1], aoi: wgsAoi.assetId })).details as { bands: Array<{ count: number }> }).bands[0].count).toBeGreaterThan(0);
  const dispAoi = upsertAsset(cwd, { kind: "vector", localPath: "box.geojson", dataRole: "display_only", spatial: { frame: "projected", crs: "EPSG:32632" } });
  await expect(call("geo_band_stats", { asset: "scene.tif", aoi: dispAoi.assetId })).rejects.toThrow(/display_only/);
  const ptAoi = upsertAsset(cwd, { kind: "vector", localPath: "in.geojson", spatial: { frame: "projected", crs: "EPSG:32632" } });
  await expect(call("geo_band_stats", { asset: "scene.tif", aoi: ptAoi.assetId })).rejects.toThrow("AOI 需要多边形");
  await writeFile(join(cwd, "px2.tif"), new Uint8Array(writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), { width: 2, height: 2, ProjectedCSTypeGeoKey: 32767 })));
  await expect(call("geo_band_stats", { asset: "px2.tif", aoi: wgsAoi.assetId })).rejects.toThrow("AOI 坐标框架与栅格不兼容");

  // Strict GeoJSON validation (null, bad features, 1-pt LineString, unclosed/empty ring) & geographic overflow & auto-inspect/singular coords
  for (const [f, body, re] of [["null.geojson", "null", /无效的 GeoJSON/], ["badfc.geojson", JSON.stringify({ type: "FeatureCollection", features: null }), /features/], ["l1.geojson", JSON.stringify({ type: "LineString", coordinates: [[0, 0]] }), /退化/], ["unclosed.geojson", JSON.stringify({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }), /闭合/], ["emptyring.geojson", JSON.stringify({ type: "Polygon", coordinates: [[]] }), /不能为空/]] as const) {
    await writeFile(join(cwd, f), body); await expect(call("geo_vector_io", { asset: f })).rejects.toThrow(re);
  }
  await writeFile(join(cwd, "bad-geo.geojson"), JSON.stringify(rectPoly(500000, 0, 500010, 10)));
  await expect(call("geo_vector_measure", { asset: "bad-geo.geojson", frame: "geographic", crs: "EPSG:4326" })).rejects.toThrow("坐标超出经纬度范围");
  expect((await call("geo_coords", { asset: "scene.tif", point: [1, 1], from: "pixel", to: "EPSG:32632" })).details).toMatchObject({ point: [500010, 99990] });
  const parentR = upsertAsset(cwd, { kind: "raster", localPath: "scene.tif", spatial: { frame: "projected", crs: "EPSG:32632" } });
  const sing = upsertAsset(cwd, { kind: "image", localPath: "scene.tif", dataRole: "display_only", spatial: { frame: "projected", crs: "EPSG:32632", parentTransform: { parentId: parentR.assetId, affine: [0, 0, 0, 0, 0, 0] } } });
  await expect(call("geo_coords", { viewId: sing.assetId, point: [0, 0], from: "view", to: "EPSG:32632" })).rejects.toThrow("不可逆");

  // Geodesic distance: mixed geometries (Point + far LineString), antimeridian ±180°, polar/high-lat, long great-circle arc
  await writeFile(join(cwd, "mix-a.geojson"), JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0] } }, { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[10, 10], [10, 11]] } }] }));
  await writeFile(join(cwd, "mix-b.geojson"), JSON.stringify({ type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 0.001] } }, { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[20, 20], [20, 21]] } }] }));
  const mixDist = (await call("geo_vector_relate", { asset: "mix-a.geojson", other: "mix-b.geojson", op: "distance", frame: "geographic", otherFrame: "geographic" })).details as { value: number };
  expect(mixDist.value).toBeCloseTo(111.195, 0);

  await writeFile(join(cwd, "am-pt.geojson"), JSON.stringify({ type: "Point", coordinates: [179.9, 0] }));
  await writeFile(join(cwd, "am-ln.geojson"), JSON.stringify({ type: "LineString", coordinates: [[-179.9, -1], [-179.9, 1]] }));
  const amDist = (await call("geo_vector_relate", { asset: "am-pt.geojson", other: "am-ln.geojson", op: "distance", frame: "geographic", otherFrame: "geographic" })).details as { value: number };
  expect(amDist.value).toBeCloseTo(22239.016, 0);

  await writeFile(join(cwd, "pol-pt.geojson"), JSON.stringify({ type: "Point", coordinates: [0, 89] }));
  await writeFile(join(cwd, "pol-ln.geojson"), JSON.stringify({ type: "LineString", coordinates: [[-90, 88], [90, 88]] }));
  const polDist = (await call("geo_vector_relate", { asset: "pol-pt.geojson", other: "pol-ln.geojson", op: "distance", frame: "geographic", otherFrame: "geographic" })).details as { value: number };
  expect(polDist.value).toBeCloseTo(111195.08, 0);

  await writeFile(join(cwd, "arc-pt.geojson"), JSON.stringify({ type: "Point", coordinates: [45, 54.7356103] }));
  await writeFile(join(cwd, "arc-ln.geojson"), JSON.stringify({ type: "LineString", coordinates: [[0, 45], [90, 45]] }));
  const arcDist = (await call("geo_vector_relate", { asset: "arc-pt.geojson", other: "arc-ln.geojson", op: "distance", frame: "geographic", otherFrame: "geographic" })).details as { value: number };
  expect(arcDist.value).toBeLessThan(1);

  // validateGeom prototype key rejection & GeometryCollection max nesting depth
  await writeFile(join(cwd, "proto.geojson"), JSON.stringify({ type: "Feature", properties: {}, geometry: { type: "toString", coordinates: [0, 0] } }));
  await expect(call("geo_vector_io", { asset: "proto.geojson" })).rejects.toThrow(/不支持的 GeoJSON 几何类型/);
  let deep: Record<string, unknown> = { type: "Point", coordinates: [0, 0] };
  for (let i = 0; i < 40; i++) deep = { type: "GeometryCollection", geometries: [deep] };
  await writeFile(join(cwd, "deep.geojson"), JSON.stringify(deep));
  await expect(call("geo_vector_io", { asset: "deep.geojson" })).rejects.toThrow(/嵌套深度/);
});

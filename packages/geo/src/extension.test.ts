import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAsset, upsertAsset } from "@rspi/core";
import { writeArrayBuffer } from "geotiff";
import { PNG } from "pngjs";
import { afterEach, beforeEach, expect, it } from "vitest";
import geo from "./extension.js";

let cwd: string;
const registry = new Map<string, ToolDefinition>();
const entries: unknown[] = [];
let ctx: ExtensionToolContext;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-geo-tools-"));
  entries.length = 0;
  const pi = {
    registerTool: (tool: ToolDefinition) => registry.set(tool.name, tool),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as unknown as ExtensionAPI;
  ctx = {
    cwd,
    isProjectTrusted: () => false,
    model: { input: ["image"] },
    sessionManager: { getBranch: () => [...entries] },
  } as unknown as ExtensionToolContext;
  geo(pi);
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});
const call = (name: string, params: Record<string, unknown>) =>
  registry.get(name)!.execute("call-1", params, undefined, undefined, ctx);
async function tif() {
  const values = new Uint16Array([10, 30, 0, 0, 50, 100, 90, 30, 10, 30, 30, 20, 30, 20, 10, 30]);
  await writeFile(
    join(cwd, "scene.tif"),
    new Uint8Array(
      writeArrayBuffer(values, {
        width: 4,
        height: 2,
        GDAL_NODATA: "0",
        ModelPixelScale: [10, 10, 0],
        ModelTiepoint: [0, 0, 0, 500000, 100000, 0],
        ProjectedCSTypeGeoKey: 32632,
        GTModelTypeGeoKey: 1,
      }),
    ),
  );
}
it("runs the registered Pi tools through a crop, asset ledger, and inverse view-coordinate mapping", async () => {
  await tif();
  const inspected = await call("geo_inspect", { asset: "scene.tif" });
  expect(inspected.details).toMatchObject({
    kind: "raster",
    spatial: { crs: "EPSG:32632", bbox: [500000, 99980, 500040, 100000] },
    spectral: { dtype: "uint16", bandCount: 2 },
  });
  const original = JSON.parse(inspected.content[0].type === "text" ? inspected.content[0].text : "");
  const result = await call("geo_view", {
    asset: original.assetId,
    mode: "window",
    window: [1, 0, 2, 2],
    maxSize: 1,
  });
  const { viewId, path } = result.details as { viewId: string; path: string };
  expect(PNG.sync.read(await readFile(join(cwd, path))).width).toBe(1);
  expect(result.content[1]?.type).toBe("image");
  expect(getAsset(cwd, viewId)).toMatchObject({
    kind: "image",
    dataRole: "display_only",
    spatial: { parentTransform: { parentId: original.assetId } },
  });
  expect(JSON.parse(await readFile(join(cwd, path.replace(".png", ".json")), "utf8"))).toMatchObject({
    viewId,
    pixelWindow: [1, 0, 2, 2],
  });
  expect(
    (await call("geo_coords", { viewId, point: [0.5, 0.5], from: "view", to: "EPSG:32632" })).details,
  ).toMatchObject({ point: [500020, 99990] });
  expect(
    (await call("geo_coords", { viewId, point: [500020, 99990], from: "EPSG:32632", to: "view" })).details,
  ).toMatchObject({ point: [0.5, 0.5] });
  await expect(call("geo_band_stats", { asset: path })).rejects.toThrow(/display_only/);
  expect(entries.filter((e) => (e as { customType: string }).customType === "rspi-asset")).toHaveLength(2);
});
it("uses original uint16 samples, excludes nodata and records index GeoTIFF extents and units", async () => {
  await tif();
  const out = await call("geo_index", {
    asset: "scene.tif",
    index: "NDVI",
    bands: [2, 1],
    window: [0, 0, 2, 1],
    threshold: 0.3,
  });
  expect(out.details).toMatchObject({
    statistics: { count: 1, mean: 0.5 },
    countAbove: 1,
    areaAbove: 100,
    areaUnit: "m²",
    asset: {
      spatial: { width: 2, height: 1, bbox: [500000, 99990, 500020, 100000] },
      spectral: { dtype: "float32" },
    },
  });
  const asset = (out.details as { asset: { assetId: string } }).asset;
  expect((await call("geo_band_stats", { asset: asset.assetId })).details).toMatchObject({
    bands: [{ count: 1, min: 0.5, max: 0.5 }],
  });
});
it("refuses unspecified vector units and uses planar pixel and projected meters explicitly", async () => {
  await writeFile(
    join(cwd, "roi.geojson"),
    JSON.stringify({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [3, 0],
          [3, 4],
          [0, 4],
          [0, 0],
        ],
      ],
    }),
  );
  await expect(call("geo_vector_measure", { asset: "roi.geojson" })).rejects.toThrow(/声明/);
  for (const frame of ["pixel", "projected"]) {
    const args = { asset: "roi.geojson", frame, ...(frame === "projected" ? { crs: "EPSG:32632" } : {}) };
    expect((await call("geo_vector_measure", args)).details).toMatchObject({
      area: 12,
      length: 14,
      unit: frame === "pixel" ? "px" : "m",
      centroid: [1.5, 2],
    });
    expect(
      (await call("geo_vector_relate", { ...args, op: "intersects", other: "roi.geojson" })).details,
    ).toMatchObject({ value: true });
  }
  expect(
    (await call("geo_vector_measure", { asset: "roi.geojson", frame: "geographic", crs: "EPSG:4326" }))
      .details,
  ).toMatchObject({ unit: "m", area: expect.any(Number) });
  await expect(
    call("geo_vector_measure", { asset: "roi.geojson", frame: "projected", crs: "EPSG:4326" }),
  ).rejects.toThrow(/不匹配/);
});

it("requires the second file's coordinate space and transforms it independently", async () => {
  await writeFile(join(cwd, "projected.geojson"), JSON.stringify({ type: "Point", coordinates: [500000, 0] }));
  await writeFile(join(cwd, "other.geojson"), JSON.stringify({ type: "Point", coordinates: [9, 0] }));
  const asset = upsertAsset(cwd, {
    kind: "vector", localPath: "projected.geojson", spatial: { frame: "projected", crs: "EPSG:32632" },
  });
  const args = { asset: asset.assetId, other: "other.geojson", op: "distance" };
  await expect(call("geo_vector_relate", args)).rejects.toThrow(/第二个矢量/);
  const result = await call("geo_vector_relate", { ...args, otherFrame: "geographic", otherCrs: "EPSG:4326" });
  expect(result.details).toMatchObject({ value: expect.closeTo(0, 4), unit: "m" });
  await expect(call("geo_vector_relate", { ...args, otherFrame: "pixel" })).rejects.toThrow(/不能直接比较/);
  upsertAsset(cwd, { kind: "vector", localPath: "other.geojson", spatial: { frame: "geographic", crs: "EPSG:4326" } });
  expect((await call("geo_vector_relate", args)).details).toMatchObject({ value: expect.closeTo(0, 4) });
});

it("rejects a display-only AOI at the statistical tool entry point", async () => {
  await tif();
  await writeFile(join(cwd, "aoi.geojson"), JSON.stringify({ type: "Polygon", coordinates: [
    [[500000, 99980], [500040, 99980], [500040, 100000], [500000, 100000], [500000, 99980]],
  ] }));
  const aoi = upsertAsset(cwd, {
    kind: "vector", localPath: "aoi.geojson", dataRole: "display_only", spatial: { frame: "projected", crs: "EPSG:32632" },
  });
  await expect(call("geo_band_stats", { asset: "scene.tif", aoi: aoi.assetId })).rejects.toThrow(/display_only/);
});

it("uses configured vision only when the primary model cannot receive images", async () => {
  await tif();
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ roles: { vision: "vision/model" } }));
  Object.assign(ctx, {
    isProjectTrusted: () => true,
    model: { input: ["text"] },
    modelRegistry: {
      find: () => ({ input: ["image"] }),
      streamSimple: (_model: unknown, request: { messages: Array<{ content: Array<{ type: string }> }> }) => {
        expect(request.messages[0].content[1].type).toBe("image");
        return { result: async () => ({ content: [{ type: "text", text: "场景中可见亮暗交界。" }] }) };
      },
    },
  });
  const result = await call("geo_view", { asset: "scene.tif", mode: "overview", stretch: "categorical" });
  expect(result.details).toMatchObject({ legend: expect.any(Array), description: "场景中可见亮暗交界。" });
  expect(result.content.every((c) => c.type === "text")).toBe(true);
});

it("clips and reprojects vector overlays onto the requested raster window", async () => {
  await tif();
  await writeFile(
    join(cwd, "marker.geojson"),
    JSON.stringify({ type: "Point", coordinates: [500025, 99995] }),
  );
  const { upsertAsset } = await import("@rspi/core");
  const marker = upsertAsset(cwd, {
    kind: "vector",
    localPath: "marker.geojson",
    spatial: { frame: "projected", crs: "EPSG:32632" },
  });
  const result = await call("geo_view", {
    asset: "scene.tif",
    mode: "window",
    window: [1, 0, 3, 2],
    overlays: [{ asset: marker.assetId, style: { color: "#ff0000", opacity: 1 } }],
  });
  const image = PNG.sync.read(await readFile(join(cwd, (result.details as { path: string }).path)));
  expect(Array.from(image.data.subarray(4, 8))).toEqual([255, 0, 0, 255]);
});

it("filters and persists GeoJSON via geo_vector_io, clips geo_band_stats with cross-CRS AOI, and rejects geographic coordinate overflow", async () => {
  await tif();

  // 1. geo_vector_io filter + write: true
  await writeFile(join(cwd, "parcels.geojson"), JSON.stringify({
    type: "FeatureCollection",
    features: [
      { type: "Feature", properties: { kind: "water", name: "lake" }, geometry: { type: "Polygon", coordinates: [[[500000, 99980], [500020, 99980], [500020, 100000], [500000, 100000], [500000, 99980]]] } },
      { type: "Feature", properties: { kind: "urban", name: "road" }, geometry: { type: "Point", coordinates: [500030, 99990] } },
    ],
  }));
  const readOnlyIo = await call("geo_vector_io", { asset: "parcels.geojson", filter: { field: "kind", equals: "water" } });
  expect(readOnlyIo.details).toMatchObject({ count: 1, fields: ["kind", "name"], sample: [{ kind: "water", name: "lake" }] });

  const writtenIo = await call("geo_vector_io", {
    asset: "parcels.geojson",
    filter: { field: "kind", equals: "water" },
    write: true,
    frame: "projected",
    crs: "EPSG:32632",
  });
  expect(writtenIo.details).toMatchObject({ count: 1, asset: { kind: "vector", spatial: { frame: "projected", crs: "EPSG:32632" } } });

  // 2. geo_band_stats 合法多边形 AOI（同 CRS 与跨 CRS EPSG:4326）裁剪统计，以及非多边形/不兼容 CRS 拒绝
  const statsSame = await call("geo_band_stats", {
    asset: "scene.tif",
    bands: [1],
    aoi: (writtenIo.details as { asset: { assetId: string } }).asset.assetId,
  });
  expect(statsSame.details).toMatchObject({ bands: [{ band: 1, count: 3 }] });

  // 跨 CRS WGS84 AOI 覆盖 scene.tif 左半区域
  await writeFile(join(cwd, "wgs84-aoi.geojson"), JSON.stringify({
    type: "Polygon",
    coordinates: [[[8.9999, 0.9044], [9.0002, 0.9044], [9.0002, 0.9047], [8.9999, 0.9047], [8.9999, 0.9044]]],
  }));
  const wgsAoi = upsertAsset(cwd, {
    kind: "vector", localPath: "wgs84-aoi.geojson", spatial: { frame: "geographic", crs: "EPSG:4326" },
  });
  const statsCross = await call("geo_band_stats", { asset: "scene.tif", bands: [1], aoi: wgsAoi.assetId });
  expect((statsCross.details as { bands: Array<{ count: number }> }).bands[0].count).toBeGreaterThan(0);

  // 非多边形 Point AOI 报错与像素/地理不兼容报错
  await writeFile(join(cwd, "pt.geojson"), JSON.stringify({ type: "Point", coordinates: [500010, 99990] }));
  const ptAsset = upsertAsset(cwd, { kind: "vector", localPath: "pt.geojson", spatial: { frame: "projected", crs: "EPSG:32632" } });
  await expect(call("geo_band_stats", { asset: "scene.tif", aoi: ptAsset.assetId })).rejects.toThrow("AOI 需要多边形");
  const pxAoi = upsertAsset(cwd, { kind: "vector", localPath: "pt.geojson", spatial: { frame: "pixel", crs: null } });
  await writeFile(join(cwd, "px.tif"), new Uint8Array(writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), {
    width: 2, height: 2, ProjectedCSTypeGeoKey: 32767,
  })));
  await expect(call("geo_band_stats", { asset: "px.tif", aoi: wgsAoi.assetId })).rejects.toThrow("AOI 坐标框架与栅格不兼容");
  expect(pxAoi.assetId).toBeTruthy();

  // 3. vector.ts geographic 经纬度越界 (|x|>180 || |y|>90) 拒绝
  await writeFile(join(cwd, "bad-geo.geojson"), JSON.stringify({
    type: "Polygon",
    coordinates: [[[500000, 0], [500010, 0], [500010, 10], [500000, 10], [500000, 0]]],
  }));
  await expect(
    call("geo_vector_measure", { asset: "bad-geo.geojson", frame: "geographic", crs: "EPSG:4326" }),
  ).rejects.toThrow("坐标超出经纬度范围");
});

it("covers geo_vector_measure pixelSize/geodesic, geo_vector_relate ops, geo_coords auto-inspect/singular, and additional spectral indices", async () => {
  await tif();
  await writeFile(join(cwd, "box.geojson"), JSON.stringify({
    type: "Polygon",
    coordinates: [[[500000, 99980], [500020, 99980], [500020, 100000], [500000, 100000], [500000, 99980]]],
  }));
  await writeFile(join(cwd, "inner.geojson"), JSON.stringify({
    type: "Point",
    coordinates: [500010, 99990],
  }));

  // pixelSize 换算与 projected geodesic 大地量测
  const pxMeasured = await call("geo_vector_measure", { asset: "box.geojson", frame: "pixel", pixelSize: [2, 3] });
  expect(pxMeasured.details).toMatchObject({ areaM2: 2400 });
  const geoMeasured = await call("geo_vector_measure", { asset: "box.geojson", frame: "projected", crs: "EPSG:32632", geodesic: true });
  expect(geoMeasured.details).toMatchObject({ areaM2: expect.any(Number), lengthM: expect.any(Number) });

  // contains / within / buffer
  expect((await call("geo_vector_relate", {
    asset: "box.geojson", other: "inner.geojson", op: "contains", frame: "projected", crs: "EPSG:32632", otherFrame: "projected", otherCrs: "EPSG:32632",
  })).details).toMatchObject({ value: true });
  expect((await call("geo_vector_relate", {
    asset: "inner.geojson", other: "box.geojson", op: "within", frame: "projected", crs: "EPSG:32632", otherFrame: "projected", otherCrs: "EPSG:32632",
  })).details).toMatchObject({ value: true });
  expect((await call("geo_vector_relate", {
    asset: "inner.geojson", op: "buffer", radius: 10, frame: "projected", crs: "EPSG:32632",
  })).details).toMatchObject({ geometry: { type: "Polygon" }, unit: "m" });

  // geo_coords 仅传未勘查 asset 自动 inspect 转换 & 奇异矩阵拒绝
  const coordsAuto = await call("geo_coords", { asset: "scene.tif", point: [1, 1], from: "pixel", to: "EPSG:32632" });
  expect(coordsAuto.details).toMatchObject({ point: [500010, 99990] });
  const parentRaster = upsertAsset(cwd, {
    kind: "raster",
    localPath: "scene.tif",
    spatial: { frame: "projected", crs: "EPSG:32632" },
  });
  const singularView = upsertAsset(cwd, {
    kind: "image",
    localPath: "scene.tif",
    dataRole: "display_only",
    spatial: { frame: "projected", crs: "EPSG:32632", parentTransform: { parentId: parentRaster.assetId, affine: [0, 0, 0, 0, 0, 0] } },
  });
  await expect(call("geo_coords", { viewId: singularView.assetId, point: [0, 0], from: "view", to: "EPSG:32632" })).rejects.toThrow("不可逆");

  // 3 波段影像测试 NDWI / MNDWI / NDBI / SAVI / EVI
  const b3 = new Uint16Array([
    100, 50, 20,   200, 100, 40,
    300, 150, 60,  400, 200, 80,
  ]);
  await writeFile(join(cwd, "tri.tif"), new Uint8Array(writeArrayBuffer(b3, {
    width: 2, height: 2, ModelPixelScale: [10, 10, 0], ModelTiepoint: [0, 0, 0, 500000, 100000, 0], ProjectedCSTypeGeoKey: 32632, GTModelTypeGeoKey: 1,
  })));
  for (const [index, bands] of [
    ["NDWI", [2, 1]],
    ["MNDWI", [2, 3]],
    ["NDBI", [3, 1]],
    ["SAVI", [1, 2]],
    ["EVI", [1, 2, 3]],
  ] as const) {
    const res = await call("geo_index", { asset: "tri.tif", index, bands: [...bands], scale: 1000 });
    expect((res.details as { statistics: { count: number } }).statistics.count).toBe(4);
  }
});

it("reports pixel limit error without remote MCP wording when geo_index exceeds geoIndexMaxPixels", async () => {
  await tif();
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ limits: { geoIndexMaxPixels: 2 } }));
  Object.assign(ctx, { isProjectTrusted: () => true });
  await expect(
    call("geo_index", { asset: "scene.tif", index: "NDVI", bands: [2, 1] }),
  ).rejects.toThrow(/^运算超过像元上限，请缩小窗口或指定 maxSize$/);
});

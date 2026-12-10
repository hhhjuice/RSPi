import Group from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import { get as projection } from "ol/proj.js";
import { afterEach, expect, it, vi } from "vitest";
import { fileUrl } from "../protocol/rest";
import { openMapFile, openMapView, useMapStore } from "../stores/map-store";
import { ensureProjection, imageExtent, loadLayer, olProjectionFor, PIXEL_PROJECTION } from "./sources";

afterEach(() => { vi.unstubAllGlobals(); useMapStore.getState().reset(); });

it("GeoTIFF 走 /views/overview?path= 并与投影 GeoJSON 对齐", async () => {
  const bbox = [500000, 4099360, 500640, 4100000], requestedUrls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requestedUrls.push(url);
    if (url.includes("/views/overview")) return Response.json({ url: "/api/files/p/cache/overview.png", bbox, width: 64, height: 64, crs: "EPSG:3857" });
    if (url.endsWith(".geojson")) return Response.json({ type: "LineString", crs: { type: "name", properties: { name: "EPSG:3857" } }, coordinates: [[bbox[0], bbox[1]], [bbox[2], bbox[3]]] });
    throw Error("Unexpected URL: " + url);
  });

  expect([openMapFile("数据/r.tif"), openMapFile("corners.geojson")]).toEqual(["opened", "opened"]);
  const [raster, vector] = await Promise.all(useMapStore.getState().layers.map((item) => loadLayer("p", item, new AbortController().signal)));
  expect(raster.frame).toBe(vector.frame);
  expect(vector.extent).toEqual(bbox);
  expect(raster.layer).toBeInstanceOf(Group);
  expect((raster.layer as Group).getLayers().item(0).get("source").getImageExtent()).toEqual(vector.extent);

  const u = new URL(requestedUrls[0], "http://example.test");
  expect([u.pathname, u.searchParams.get("path"), u.searchParams.get("asset")]).toEqual(["/api/projects/p/views/overview", "数据/r.tif", null]);
  expect(fileUrl("P 1", "data/10%/原图.tif")).toBe("/api/files/P%201/data/10%25/%E5%8E%9F%E5%9B%BE.tif");
  raster.dispose(); vector.dispose();
});

it("ensureProjection 单飞去重离线 CRS 注册且支持 AbortSignal", async () => {
  let resolveRes!: (r: Response) => void;
  const get = vi.fn(() => new Promise<Response>((r) => { resolveRes = r; }));
  vi.stubGlobal("fetch", get);
  const aborted = new AbortController();
  const p1 = ensureProjection("EPSG:4547");
  const p2 = ensureProjection("EPSG:4547", aborted.signal);
  expect(get).toHaveBeenCalledTimes(1);
  aborted.abort();
  await expect(p2).rejects.toThrow();
  resolveRes(Response.json({ crs: "EPSG:4547", definition: "+proj=tmerc +lat_0=0 +lon_0=114 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs" }));
  await p1;
  await ensureProjection("EPSG:4547");
  expect(projection("EPSG:4547")?.getUnits()).toBe("m");
  expect(get).toHaveBeenCalledTimes(1);

  // 已中止 signal 在发起 fetch 之前立即拒绝，不产生孤立请求
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(ensureProjection("EPSG:4548", preAborted.signal)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

it("像素空间共用单个 RSPI:PIXEL 投影但保持逻辑 frame 隔离，/views/window 缓存命中且支持 geo_view 与矢量", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    if (url.endsWith(".geojson")) return Response.json({ type: "Point", coordinates: [10, 20] });
    return Response.json({ url: "/api/files/p/cache/view.png", bbox: urls.length === 1 ? [0, 0, 100, 50] : [20, 10, 60, 40], crs: null, width: 100, height: 50 });
  }));

  expect(openMapFile("数据/scene.tif")).toBe("opened");
  const display = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal);
  expect(display.frame).toBe("pixel:file:数据/scene.tif");
  expect(display.extent).toEqual([0, -50, 100, -0]);
  expect(olProjectionFor(display.frame)).toBe(PIXEL_PROJECTION);
  expect(projection(display.frame)).toBeNull();

  await display.window!([20, -40, 60, -10], 300);
  const wu = new URL(urls[1], "http://example.test");
  expect([wu.pathname, wu.searchParams.get("path"), wu.searchParams.get("bbox"), wu.searchParams.get("bboxCrs")]).toEqual(["/api/projects/p/views/window", "数据/scene.tif", "20,10,60,40", "pixel"]);
  // 同窗口再次请求命中 LRU，不再发网络请求
  await display.window!([20, -40, 60, -10], 300);
  expect(urls).toHaveLength(2);

  expect(openMapView({ assetId: "v1", viewId: "v1", parentAssetId: "a1", path: "views/v.png", width: 20, height: 15, bbox: [20, 10, 60, 40], crs: null, frame: "pixel", pixelWindow: [20, 10, 40, 30] })).toBe(true);
  const crop = await loadLayer("p", useMapStore.getState().layers[1], new AbortController().signal);
  expect(crop.frame).toBe("pixel:a1");
  expect(crop.frame).not.toBe(display.frame);
  expect(olProjectionFor(crop.frame)).toBe(PIXEL_PROJECTION);
  expect(crop.extent).toEqual(imageExtent([20, 10, 60, 40], null));
  expect(openMapView({})).toBe(false);

  expect(openMapFile("roi.geojson")).toBe("opened");
  const vec = await loadLayer("p", useMapStore.getState().layers[2], new AbortController().signal);
  expect(vec.frame).toBe("EPSG:3857");
  expect(vec.extent.every(Number.isFinite)).toBe(true);
  crop.dispose(); display.dispose(); vec.dispose();
});

it("普通图片按自然尺寸定位，拦截已中止信号、零尺寸图与非法路径", async () => {
  class FakeImage { src = ""; naturalWidth = 320; naturalHeight = 240; removeAttribute() {} async decode() {} }
  vi.stubGlobal("Image", FakeImage);
  expect(openMapFile("outputs/quicklook.png")).toBe("opened");
  const layer = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal);
  expect(layer.layer).toBeInstanceOf(ImageLayer);
  expect(layer.frame).toBe("pixel:file:outputs/quicklook.png");
  expect(layer.extent).toEqual([0, -240, 320, -0]);
  layer.dispose();

  const aborted = new AbortController(); aborted.abort();
  const base = { id: "x", name: "x", kind: "view" as const, filePath: "outputs/quicklook.png", visible: true, opacity: 1, order: 0 };
  await expect(loadLayer("p", base, aborted.signal)).rejects.toThrow();

  class ZeroImage { src = ""; naturalWidth = 0; naturalHeight = 0; removeAttribute() {} async decode() {} }
  vi.stubGlobal("Image", ZeroImage);
  await expect(loadLayer("p", { ...base, filePath: "outputs/empty.png" }, new AbortController().signal)).rejects.toThrow("影像尺寸无效");
  await expect(loadLayer("p", { ...base, filePath: "../secret.png" }, new AbortController().signal)).rejects.toThrow("无效的文件路径");
  await expect(loadLayer("p", { ...base, kind: "vector", filePath: "../secret.geojson" }, new AbortController().signal)).rejects.toThrow("无效的文件路径");
});

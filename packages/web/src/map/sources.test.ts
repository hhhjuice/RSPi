import Group from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import { get as projection } from "ol/proj.js";
import { afterEach, expect, it, vi } from "vitest";
import { openMapFile, openMapView, useMapStore } from "../stores/map-store";
import { fileUrl } from "../protocol/rest";
import { ensureProjection, imageExtent, loadLayer } from "./sources";

afterEach(() => {
  vi.unstubAllGlobals();
  useMapStore.getState().reset();
});

it("renders GeoTIFF layers through backend /views/overview?path= and aligns with projected GeoJSON", async () => {
  const bbox = [500000, 4099360, 500640, 4100000];
  const requestedUrls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requestedUrls.push(url);
    if (url.includes("/views/overview")) {
      return Response.json({
        url: "/api/files/p/cache/overview.png",
        bbox,
        width: 64,
        height: 64,
        crs: "EPSG:3857",
      });
    }
    if (url.endsWith(".geojson")) {
      return Response.json({
        type: "LineString",
        crs: { type: "name", properties: { name: "EPSG:3857" } },
        coordinates: [
          [bbox[0], bbox[1]],
          [bbox[2], bbox[3]],
        ],
      });
    }
    throw Error("Unexpected URL: " + url);
  });

  expect(openMapFile("数据/r.tif")).toBe("opened");
  expect(openMapFile("corners.geojson")).toBe("opened");

  const [raster, vector] = await Promise.all(
    useMapStore.getState().layers.map((item) => loadLayer("p", item, new AbortController().signal)),
  );
  expect(raster.frame).toBe(vector.frame);
  expect(vector.extent).toEqual(bbox);
  expect(raster.layer).toBeInstanceOf(Group);
  const image = (raster.layer as Group).getLayers().item(0);
  expect(image.get("source").getImageExtent()).toEqual(vector.extent);

  const overviewUrl = new URL(requestedUrls[0], "http://example.test");
  expect(overviewUrl.pathname).toBe("/api/projects/p/views/overview");
  expect(overviewUrl.searchParams.get("path")).toBe("数据/r.tif");
  expect(overviewUrl.searchParams.get("asset")).toBeNull();
  expect(fileUrl("P 1", "data/10%/原图.tif")).toBe("/api/files/P%201/data/10%25/%E5%8E%9F%E5%9B%BE.tif");

  raster.dispose();
  vector.dispose();
});

it("registers an offline CRS from the backend only once", async () => {
  const get = vi.fn(async () =>
    Response.json({
      crs: "EPSG:4547",
      definition: "+proj=tmerc +lat_0=0 +lon_0=114 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    }),
  );
  vi.stubGlobal("fetch", get);
  await ensureProjection("EPSG:4547");
  await ensureProjection("EPSG:4547");
  expect(projection("EPSG:4547")?.getUnits()).toBe("m");
  expect(get).toHaveBeenCalledTimes(1);
});

it("opens a pixel-space preview by path, requests /views/window?path= on zoom, and loads geo_view metadata", async () => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(url);
      return Response.json({
        url: "/api/files/p/cache/view.png",
        bbox: urls.length === 1 ? [0, 0, 100, 50] : [20, 10, 60, 40],
        crs: null,
        width: 100,
        height: 50,
      });
    }),
  );

  expect(openMapFile("数据/scene.tif")).toBe("opened");
  const display = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal);
  expect(display.frame).toBe("pixel:file:数据/scene.tif");
  expect(display.extent).toEqual([0, -50, 100, -0]);

  await display.window!([20, -40, 60, -10], 300);
  const windowUrl = new URL(urls[1], "http://example.test");
  expect(windowUrl.pathname).toBe("/api/projects/p/views/window");
  expect(windowUrl.searchParams.get("path")).toBe("数据/scene.tif");
  expect(windowUrl.searchParams.get("bbox")).toBe("20,10,60,40");
  expect(windowUrl.searchParams.get("bboxCrs")).toBe("pixel");

  await display.window!([20, -40, 60, -10], 300);
  expect(urls).toHaveLength(2);

  const view = {
    assetId: "v1",
    viewId: "v1",
    parentAssetId: "a1",
    path: "views/v.png",
    width: 20,
    height: 15,
    bbox: [20, 10, 60, 40],
    crs: null,
    frame: "pixel",
    pixelWindow: [20, 10, 40, 30],
  };
  expect(openMapView(view)).toBe(true);
  const crop = await loadLayer("p", useMapStore.getState().layers[1], new AbortController().signal);
  expect(crop.frame).toBe("pixel:a1");
  expect(crop.extent).toEqual(imageExtent([20, 10, 60, 40], null));
  expect(openMapView({})).toBe(false);

  crop.dispose();
  display.dispose();
});

it("locates plain image layers via natural image dimensions without asset store", async () => {
  class FakeImage {
    src = "";
    naturalWidth = 320;
    naturalHeight = 240;
    removeAttribute() {}
    async decode() {}
  }
  vi.stubGlobal("Image", FakeImage);

  expect(openMapFile("outputs/quicklook.png")).toBe("opened");
  const layer = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal);
  expect(layer.layer).toBeInstanceOf(ImageLayer);
  expect(layer.frame).toBe("pixel:file:outputs/quicklook.png");
  expect(layer.extent).toEqual([0, -240, 320, -0]);
  layer.dispose();
});

it("loads GeoJSON as a vector layer in EPSG:3857", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ type: "Point", coordinates: [10, 20] })),
  );
  expect(openMapFile("roi.geojson")).toBe("opened");
  const layer = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal);
  expect(layer.frame).toBe("EPSG:3857");
  expect(layer.extent.every(Number.isFinite)).toBe(true);
  layer.dispose();
});

it("rejects aborted signals, zero-size images, and unsafe paths", async () => {
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    loadLayer(
      "p",
      {
        id: "img-aborted",
        name: "quicklook.png",
        kind: "view",
        filePath: "outputs/quicklook.png",
        visible: true,
        opacity: 1,
        order: 0,
      },
      aborted.signal,
    ),
  ).rejects.toThrow();

  class ZeroImage {
    src = "";
    naturalWidth = 0;
    naturalHeight = 0;
    removeAttribute() {}
    async decode() {}
  }
  vi.stubGlobal("Image", ZeroImage);
  await expect(
    loadLayer(
      "p",
      {
        id: "img-zero",
        name: "empty.png",
        kind: "view",
        filePath: "outputs/empty.png",
        visible: true,
        opacity: 1,
        order: 0,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("影像尺寸无效");

  await expect(
    loadLayer(
      "p",
      {
        id: "bad-view",
        name: "bad.png",
        kind: "view",
        filePath: "../secret.png",
        visible: true,
        opacity: 1,
        order: 0,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("无效的文件路径");

  await expect(
    loadLayer(
      "p",
      {
        id: "bad-vec",
        name: "bad.geojson",
        kind: "vector",
        filePath: "../secret.geojson",
        visible: true,
        opacity: 1,
        order: 0,
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("无效的文件路径");
});

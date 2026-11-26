import type { GeoAsset } from "@rspi/protocol";
import { createRequire } from "node:module";
import Group from "ol/layer/Group.js";
import WebGLTile from "ol/layer/WebGLTile.js";
import { get as projection } from "ol/proj.js";
import { afterEach, expect, it, vi } from "vitest";
import { openMapAsset, openMapView, useMapStore } from "../stores/map-store";
import { fileUrl } from "../protocol/rest";
import { ensureProjection, imageExtent, loadLayer, useRangeSource } from "./sources";

const asset: GeoAsset = {
  assetId: "a1",
  kind: "raster",
  localPath: "数据/scene.tif",
  spatial: {
    crs: "EPSG:32632",
    frame: "projected",
    fileSize: 32 * 1024 ** 2,
    blockBytes: 1024 ** 2,
    width: 2048,
    height: 2048,
  },
  spectral: { dtype: "uint16", bandCount: 4, hasAlpha: false },
};

it.each([
  { name: "four multispectral bands", bands: 4, alpha: false, tie: [0, 0], type: 1, bbox: [500000, 4099360, 500640, 4100000], direct: true },
  { name: "ten multispectral bands", bands: 10, alpha: false, tie: [0, 0], type: 1, bbox: [500000, 4099360, 500640, 4100000], direct: true },
  { name: "an offset tiepoint", bands: 1, alpha: false, tie: [20, 30], type: 1, bbox: [499800, 4099660, 500440, 4100300], direct: false },
  { name: "point pixels", bands: 1, alpha: false, tie: [0, 0], type: 2, bbox: [499995, 4099365, 500635, 4100005], direct: false },
  { name: "an RGBA image", bands: 4, alpha: true, tie: [0, 0], type: 1, bbox: [500000, 4099360, 500640, 4100000], direct: false },
  { name: "a legacy RGBA record", bands: 4, alpha: undefined, tie: [0, 0], type: 1, bbox: [500000, 4099360, 500640, 4100000], direct: false },
] as const)("aligns $name with projected vectors and preserves alpha", async ({ bands, alpha, tie, type, bbox, direct }) => {
  // Generate a TIFF using the same codec installed for OpenLayers.
  const require = createRequire(import.meta.url);
  const codec = createRequire(require.resolve("ol/source/GeoTIFF.js"))("geotiff");
  const tiff: ArrayBuffer = codec.writeArrayBuffer(new Uint8Array(64 * 64 * bands), {
    width: 64, height: 64, ModelPixelScale: [10, 10, 0], ModelTiepoint: [...tie, 0, 500000, 4100000, 0],
    GTModelTypeGeoKey: 1, GTRasterTypeGeoKey: type, ProjectedCSTypeGeoKey: 3857,
    ...(alpha !== false ? { PhotometricInterpretation: 2, ExtraSamples: [2] } : {}),
  });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("/views/overview")) return Response.json({
      url: "/api/files/p/cache/overview.png", bbox, width: 64, height: 64, crs: "EPSG:3857",
    });
    if (url.endsWith(".geojson")) return Response.json({
      type: "LineString", coordinates: [[bbox[0], bbox[1]], [bbox[2], bbox[3]]],
    });
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("range") ?? "");
    if (!range) throw Error("Expected a TIFF range request");
    const start = Number(range[1]), end = Math.min(Number(range[2]), tiff.byteLength - 1);
    return new Response(tiff.slice(start, end + 1), {
      status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${tiff.byteLength}` },
    });
  });
  openMapAsset({
    assetId: "r", kind: "raster", localPath: "r.tif",
    spectral: { dtype: "uint8", bandCount: bands, hasAlpha: alpha },
    spatial: { frame: "projected", crs: "EPSG:3857", bbox: [...bbox], width: 64, height: 64, fileSize: tiff.byteLength },
  });
  openMapAsset({ assetId: "v", kind: "vector", localPath: "corners.geojson", spatial: { frame: "projected", crs: "EPSG:3857" } });
  const [raster, vector] = await Promise.all(useMapStore.getState().layers.map(item =>
    loadLayer("p", item, new AbortController().signal, true)));
  expect(raster.frame).toBe(vector.frame);
  expect(vector.extent).toEqual(bbox);
  if (direct) expect(raster.layer).toBeInstanceOf(WebGLTile);
  else {
    expect(raster.layer).toBeInstanceOf(Group);
    const image = (raster.layer as Group).getLayers().item(0);
    expect(image.get("source").getImageExtent()).toEqual(vector.extent);
  }
  raster.dispose();
  vector.dispose();
});
afterEach(() => {
  vi.unstubAllGlobals();
  useMapStore.getState().reset();
});

it("budgets native decoded blocks and multiband working memory independently of file size", () => {
  expect(useRangeSource(asset, 8)).toBe(true);
  expect(useRangeSource({ ...asset, spatial: { ...asset.spatial!, fileSize: 250 * 1024 ** 2 } }, 8)).toBe(
    false,
  );
  expect(
    useRangeSource({ ...asset, spatial: { ...asset.spatial!, fileSize: 2 * 1024 ** 3, isCog: true } }, 4),
  ).toBe(true);
  expect(
    useRangeSource({ ...asset, spatial: { ...asset.spatial!, blockBytes: 100 * 1024 ** 2, isCog: true } }, 4),
  ).toBe(false);
  expect(useRangeSource({ ...asset, spatial: { ...asset.spatial!, width: 10000, height: 10000 } }, 2)).toBe(
    false,
  );
  expect(fileUrl("P 1", "data/10%/原图.tif")).toBe("/api/files/P%201/data/10%25/%E5%8E%9F%E5%9B%BE.tif");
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

it("opens a pixel-space preview in the parent frame and converts a zoom to top-left raster coordinates", async () => {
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
  const raw: GeoAsset = { ...asset, spatial: undefined };
  openMapAsset(raw);
  const display = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal, false);
  expect(display.frame).toBe("pixel:a1");
  expect(display.extent).toEqual([0, -50, 100, -0]);
  await display.window!([20, -40, 60, -10], 300);
  expect(new URL(urls[1], "http://example.test").searchParams.get("bbox")).toBe("20,10,60,40");
  expect(urls[1]).toContain("bboxCrs=pixel");
  expect(urls[1]).toContain("/views/window?");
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
  const crop = await loadLayer("p", useMapStore.getState().layers[1], new AbortController().signal, false);
  expect(crop.frame).toBe(display.frame);
  expect(crop.extent).toEqual(imageExtent([20, 10, 60, 40], null));
  expect(openMapView({})).toBe(false);
  crop.dispose();
  display.dispose();
});

it("loads GeoJSON as a real vector layer with native projected or pixel coordinates", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ type: "Point", coordinates: [10, 20] })),
  );
  openMapAsset({
    assetId: "poly",
    kind: "vector",
    localPath: "roi.geojson",
    spatial: { frame: "pixel", crs: null, parentTransform: { parentId: "a1", affine: [0, 1, 0, 0, 0, 1] } },
  });
  const layer = await loadLayer("p", useMapStore.getState().layers[0], new AbortController().signal, false);
  expect(layer.frame).toBe("pixel:a1");
  expect(layer.extent).toEqual([10, -20, 10, -20]);
  layer.dispose();
});

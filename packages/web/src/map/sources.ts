import { useAssetStore } from "../stores/asset-store";
import { fileUrl } from "../protocol/rest";
import type { GeoAsset } from "@rspi/protocol";
import GeoJSON from "ol/format/GeoJSON.js";
import type BaseLayer from "ol/layer/Base.js";
import Group from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import VectorLayer from "ol/layer/Vector.js";
import WebGLTile from "ol/layer/WebGLTile.js";
import Projection from "ol/proj/Projection.js";
import { addProjection, get as projection, transformExtent } from "ol/proj.js";
import { register } from "ol/proj/proj4.js";
import GeoTIFF from "ol/source/GeoTIFF.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import proj4 from "proj4";
import { validBounds, type Bounds, type MapLayerItem } from "../stores/map-store";

export const world = "EPSG:3857";
export interface DisplayLayer {
  layer: BaseLayer;
  frame: string;
  extent: number[];
  window?(extent: number[], size: number): Promise<void>;
  dispose(): void;
}

interface Preview {
  bbox: Bounds;
  crs: string | null;
  url: string;
  width: number;
  height: number;
}

export async function ensureProjection(code: string) {
  if (projection(code)) return;
  if (!/^EPSG:\d{4,6}$/.test(code)) throw Error("无法识别坐标系 " + code);
  const response = await fetch("/api/crs/" + code.slice(5));
  if (!response.ok) throw Error("无法加载投影定义 " + code);
  const data = await response.json();
  if (data.crs !== code || typeof data.definition !== "string") throw Error("投影定义无效");
  proj4.defs(code, data.definition);
  register(proj4);
}

export function useRangeSource(asset: GeoAsset, deviceMemory = 8) {
  const spatial = asset.spatial;
  if (!spatial?.crs || !spatial.fileSize || spatial.fileSize < 0) return false;
  // The direct RGB source omits alpha samples. Old records with extra bands need a PNG, too.
  const spectral = asset.spectral;
  if (!spectral || spectral.hasAlpha || (spectral.hasAlpha === undefined && spectral.bandCount > 1)) return false;
  const budget = Math.min(200, Math.max(24, deviceMemory * 32)) * 1024 ** 2;
  if ((spatial.blockBytes ?? 0) > Math.min(budget / 4, 16 * 1024 ** 2)) return false;
  const sampleBytes = Number(asset.spectral?.dtype.match(/\d+/)?.[0] ?? 32) / 8;
  const decoded =
    (spatial.width ?? 0) * (spatial.height ?? 0) * (asset.spectral?.bandCount ?? 1) * sampleBytes;
  return spatial.isCog === true || (spatial.fileSize <= budget && decoded <= budget * 2);
}

export function imageExtent(bounds: Bounds, crs: string | null) {
  return crs ? [...bounds] : [bounds[0], -bounds[3], bounds[2], -bounds[1]];
}

function mapExtent(bounds: Bounds, crs: string | null) {
  return crs ? transformExtent(bounds, crs, world, 16) : imageExtent(bounds, null);
}

async function preview(
  project: string,
  asset: string,
  signal: AbortSignal,
  bbox?: number[],
  crs?: string,
  size = 768,
) {
  const query = new URLSearchParams({ asset, size: String(size) });
  if (bbox) {
    query.set("bbox", bbox.join(","));
    query.set("bboxCrs", crs!);
  }
  const response = await fetch(
    "/api/projects/" + encodeURIComponent(project) + "/views/" + (bbox ? "window" : "overview") + "?" + query,
    { signal },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Error(body?.error ?? "影像视图加载失败 (" + response.status + ")");
  }
  const data: Preview = await response.json();
  if (
    !validBounds(data.bbox) ||
    typeof data.url !== "string" ||
    !data.url.startsWith("/api/files/" + encodeURIComponent(project) + "/")
  )
    throw Error("影像视图元数据无效");
  return data;
}

function imageLayer(url: string, bounds: Bounds, crs: string | null, frame: string) {
  return new ImageLayer({
    source: new ImageStatic({ url, imageExtent: imageExtent(bounds, crs), projection: crs ?? frame }),
  });
}

export function pixelFrame(id: string) {
  return "pixel:" + id;
}

function frameFor(crs: string | null, id: string) {
  if (crs) return world;
  const code = pixelFrame(id);
  if (!projection(code)) addProjection(new Projection({ code, units: "pixels", metersPerUnit: 1 }));
  return code;
}

async function previewLayer(project: string, asset: GeoAsset, signal: AbortSignal): Promise<DisplayLayer> {
  const data = await preview(project, asset.assetId, signal);
  if (data.crs) await ensureProjection(data.crs);
  const frame = frameFor(data.crs, asset.assetId);
  const extent = mapExtent(data.bbox, data.crs);
  const group = new Group({ layers: [imageLayer(data.url, data.bbox, data.crs, frame)] });
  let inFlight: AbortController | undefined;
  let previous = "";
  return {
    frame,
    extent,
    layer: group,
    dispose() {
      inFlight?.abort();
      group.getLayers().forEach((layer) => layer.dispose());
      group.dispose();
    },
    async window(view, size) {
      inFlight?.abort();
      inFlight = undefined;
      const cut = [
        Math.max(view[0], extent[0]),
        Math.max(view[1], extent[1]),
        Math.min(view[2], extent[2]),
        Math.min(view[3], extent[3]),
      ];
      if (
        cut[0] >= cut[2] ||
        cut[1] >= cut[3] ||
        (cut[2] - cut[0] >= (extent[2] - extent[0]) * 0.8 && cut[3] - cut[1] >= (extent[3] - extent[1]) * 0.8)
      ) {
        const previousLayer = group.getLayers().item(1);
        if (previousLayer) {
          group.getLayers().remove(previousLayer);
          previousLayer.dispose();
        }
        previous = "";
        return;
      }
      const bbox = data.crs ? transformExtent(cut, world, data.crs, 16) : [cut[0], -cut[3], cut[2], -cut[1]];
      const key = [size, ...bbox].join(",");
      if (previous === key) return;
      const request = new AbortController();
      inFlight = request;
      const detail = await preview(project, asset.assetId, request.signal, bbox, data.crs ?? "pixel", size);
      if (request.signal.aborted || signal.aborted) return;
      const layer = imageLayer(detail.url, detail.bbox, detail.crs, frame);
      const old = group.getLayers().item(1);
      if (old) {
        group.getLayers().remove(old);
        old.dispose();
      }
      group.getLayers().push(layer);
      previous = key;
    },
  };
}

async function locateImage(project: string, item: MapLayerItem, signal: AbortSignal) {
  const view = item.viewMetadata,
    spatial = item.asset?.spatial;
  const parentId = view?.parentAssetId ?? spatial?.parentTransform?.parentId ?? item.id;
  const crs = view?.crs ?? spatial?.crs ?? null;
  if (view?.bbox || spatial?.bbox) return { bounds: (view?.bbox ?? spatial!.bbox)!, crs, parentId };
  let width = spatial?.width,
    height = spatial?.height;
  if (!width || !height) {
    const image = new Image();
    image.src = fileUrl(project, item.asset!.localPath!);
    const abort = () => {
      image.removeAttribute("src");
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await image.decode();
    } finally {
      signal.removeEventListener("abort", abort);
    }
    signal.throwIfAborted();
    width = image.naturalWidth;
    height = image.naturalHeight;
  }
  const transform = spatial?.parentTransform;
  if (transform) {
    const parent = useAssetStore.getState().assetsById[parentId]?.spatial;
    const [x, sx, skewX, y, skewY, sy] = transform.affine;
    if (skewX || skewY || sx <= 0 || sy <= 0) throw Error("静态视图需要北向上的父影像变换");
    const extent: Bounds = [x, y, x + sx * width, y + sy * height];
    if (parent?.crs) {
      if (!parent.bbox || !parent.width || !parent.height) throw Error("父影像缺少空间变换");
      const [l, b, r, t] = parent.bbox;
      const dx = (r - l) / parent.width,
        dy = (t - b) / parent.height;
      return {
        bounds: [l + extent[0] * dx, t - extent[3] * dy, l + extent[2] * dx, t - extent[1] * dy] as Bounds,
        crs: parent.crs,
        parentId,
      };
    }
    return { bounds: extent, crs: null, parentId };
  }
  if (spatial?.bboxWgs84) return { bounds: spatial.bboxWgs84, crs: "EPSG:4326", parentId };
  return { bounds: [0, 0, width, height] as Bounds, crs: null, parentId };
}

export async function loadLayer(
  project: string,
  item: MapLayerItem,
  signal: AbortSignal,
  webgl: boolean,
): Promise<DisplayLayer> {
  const { asset, viewMetadata: view } = item;
  const path = view?.path ?? asset?.localPath;
  if (!path) throw Error("缺少本地文件路径");
  const url = fileUrl(project, path);
  const spatial = asset?.spatial;
  const crs = view?.crs ?? spatial?.crs ?? null;
  if (crs) await ensureProjection(crs);
  if (item.kind === "view") {
    const image = await locateImage(project, item, signal);
    if (image.crs) await ensureProjection(image.crs);
    const frame = frameFor(image.crs, image.parentId);
    const layer = imageLayer(url, image.bounds, image.crs, frame);
    return { layer, extent: mapExtent(image.bounds, image.crs), frame, dispose: () => layer.dispose() };
  }
  if (item.kind === "vector") {
    if (!/\.(geojson|json)$/i.test(path)) throw Error("地图支持 GeoJSON 矢量文件");
    const response = await fetch(url, { signal });
    if (!response.ok) throw Error("矢量文件加载失败 (" + response.status + ")");
    const json = await response.json();
    const legacy = json.crs?.properties?.name;
    const source =
      crs ?? (typeof legacy === "string" ? legacy.replace(/^urn:ogc:def:crs:EPSG::/i, "EPSG:") : "EPSG:4326");
    const frame = frameFor(
      spatial?.frame === "pixel" ? null : source,
      spatial?.parentTransform?.parentId ?? item.id,
    );
    if (frame === world) await ensureProjection(source);
    const features = new GeoJSON().readFeatures(json, {
      dataProjection: frame === world ? source : frame,
      featureProjection: frame,
    });
    if (frame !== world) for (const feature of features) feature.getGeometry()?.scale(1, -1, [0, 0]);
    const vector = new VectorSource({ features });
    if (!vector.getExtent()?.every(Number.isFinite)) throw Error("矢量文件没有可显示的几何");
    const layer = new VectorLayer({ source: vector });
    return { layer, frame, extent: vector.getExtent()!, dispose: () => layer.dispose() };
  }
  if (!asset) throw Error("缺少栅格资产");
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  let candidate = asset;
  if (webgl && spatial?.crs && !spatial.fileSize) {
    const header = await fetch(url, { method: "HEAD", signal });
    const size = Number(header.headers.get("Content-Length"));
    if (header.ok && size > 0) candidate = { ...asset, spatial: { ...spatial, fileSize: size } };
  }
  if (webgl && crs && validBounds(spatial?.bbox) && useRangeSource(candidate, memory)) {
    const bounds = spatial.bbox;
    const bands = (asset.spectral?.bandCount ?? 1) < 3 ? [1] : [1, 2, 3];
    const source = new GeoTIFF({
      sources: [
        {
          url,
          bands,
          min: asset.spectral?.displayRanges?.map((r) => r?.[0]),
          max: asset.spectral?.displayRanges?.map((r) => r?.[1]),
        },
      ],
      projection: crs,
      sourceOptions: { allowFullFile: false, maxRanges: 1, cacheSize: 64 },
      transition: 0,
    });
    try {
      const nativeView = await source.getView();
      const native = nativeView.extent;
      // OL's tile grid can omit the raster tiepoint offset or the PixelIsPoint half-cell shift.
      if (!validBounds(native) || !bounds.every((edge, i) =>
        Math.abs(edge - native[i]) <= 16 * Number.EPSILON * Math.max(1, Math.abs(edge), Math.abs(native[i])),
      )) throw Error("直读瓦片与勘查坐标范围不一致");
      const layer = new WebGLTile({ source, cacheSize: 64 });
      return {
        layer,
        frame: world,
        extent: mapExtent(bounds, crs),
        dispose() {
          layer.dispose();
          source.dispose();
        },
      };
    } catch {
      source.dispose();
      signal.throwIfAborted();
    }
  }
  return previewLayer(project, asset, signal);
}

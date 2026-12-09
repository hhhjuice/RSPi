import { fileUrl } from "../protocol/rest";
import GeoJSON from "ol/format/GeoJSON.js";
import type BaseLayer from "ol/layer/Base.js";
import Group from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import VectorLayer from "ol/layer/Vector.js";
import Projection from "ol/proj/Projection.js";
import { addProjection, get as projection, transformExtent } from "ol/proj.js";
import { register } from "ol/proj/proj4.js";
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

export function imageExtent(bounds: Bounds, crs: string | null) {
  return crs ? [...bounds] : [bounds[0], -bounds[3], bounds[2], -bounds[1]];
}

function mapExtent(bounds: Bounds, crs: string | null) {
  return crs ? transformExtent(bounds, crs, world, 16) : imageExtent(bounds, null);
}

async function preview(
  project: string,
  path: string,
  signal: AbortSignal,
  bbox?: number[],
  crs?: string,
  size = 768,
) {
  const query = new URLSearchParams({ path, size: String(size) });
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

async function previewLayer(
  project: string,
  path: string,
  layerId: string,
  signal: AbortSignal,
): Promise<DisplayLayer> {
  const data = await preview(project, path, signal);
  if (data.crs) await ensureProjection(data.crs);
  const frame = frameFor(data.crs, layerId);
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
      const detail = await preview(project, path, request.signal, bbox, data.crs ?? "pixel", size);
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

async function locateImage(project: string, item: MapLayerItem, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const view = item.viewMetadata;
  const parentId = view?.parentAssetId ?? item.id;
  const crs = view?.crs ?? null;
  if (view?.bbox) return { bounds: view.bbox, crs, parentId };

  const image = new Image();
  image.src = fileUrl(project, path);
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
  if (!(image.naturalWidth > 0 && image.naturalHeight > 0)) {
    throw Error("影像尺寸无效");
  }
  return { bounds: [0, 0, image.naturalWidth, image.naturalHeight] as Bounds, crs: null, parentId };
}

export async function loadLayer(
  project: string,
  item: MapLayerItem,
  signal: AbortSignal,
): Promise<DisplayLayer> {
  const view = item.viewMetadata;
  const path = view?.path ?? item.filePath;
  if (!path) throw Error("缺少本地文件路径");
  const url = fileUrl(project, path);
  if ((item.kind === "view" || item.kind === "vector") && url === "#") {
    throw Error("无效的文件路径");
  }
  const crs = view?.crs ?? null;
  if (crs) await ensureProjection(crs);
  if (item.kind === "view") {
    const image = await locateImage(project, item, path, signal);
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
    await ensureProjection(source);
    const features = new GeoJSON().readFeatures(json, {
      dataProjection: source,
      featureProjection: world,
    });
    const vector = new VectorSource({ features });
    if (!vector.getExtent()?.every(Number.isFinite)) throw Error("矢量文件没有可显示的几何");
    const layer = new VectorLayer({ source: vector });
    return { layer, frame: world, extent: vector.getExtent()!, dispose: () => layer.dispose() };
  }
  return previewLayer(project, path, item.id, signal);
}

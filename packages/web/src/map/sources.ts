import GeoJSON from "ol/format/GeoJSON.js";
import type BaseLayer from "ol/layer/Base.js";
import Group from "ol/layer/Group.js";
import ImageLayer from "ol/layer/Image.js";
import VectorLayer from "ol/layer/Vector.js";
import Projection from "ol/proj/Projection.js";
import { addProjection, get as getProj, transformExtent } from "ol/proj.js";
import { register } from "ol/proj/proj4.js";
import ImageStatic from "ol/source/ImageStatic.js";
import VectorSource from "ol/source/Vector.js";
import proj4 from "proj4";
import { fileUrl } from "../protocol/rest";
import { validBounds, type Bounds, type MapLayerItem } from "../stores/map-store";

export const world = "EPSG:3857";
export const PIXEL_PROJECTION = "RSPI:PIXEL";

export interface DisplayLayer {
  layer: BaseLayer; frame: string; extent: number[];
  window?(extent: number[], size: number): Promise<void>;
  dispose(): void;
}
interface Preview { bbox: Bounds; crs: string | null; url: string; width: number; height: number; }

const inFlightProj = new Map<string, Promise<void>>();

export function olProjectionFor(frame: string): string {
  if (frame === world) return world;
  if (!getProj(PIXEL_PROJECTION)) addProjection(new Projection({ code: PIXEL_PROJECTION, units: "pixels", metersPerUnit: 1 }));
  return PIXEL_PROJECTION;
}

export async function ensureProjection(code: string, signal?: AbortSignal) {
  if (getProj(code)) return;
  if (!/^EPSG:\d{4,6}$/.test(code)) throw Error(`无法识别坐标系 ${code}`);
  signal?.throwIfAborted();
  let task = inFlightProj.get(code);
  if (!task) {
    task = (async () => {
      const res = await fetch(`/api/crs/${code.slice(5)}`);
      if (!res.ok) throw Error(`无法加载投影定义 ${code}`);
      const data = await res.json();
      if (data.crs !== code || typeof data.definition !== "string") throw Error("投影定义无效");
      proj4.defs(code, data.definition);
      register(proj4);
    })().finally(() => inFlightProj.delete(code));
    inFlightProj.set(code, task);
  }
  if (!signal) { await task; return; }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(() => { signal.removeEventListener("abort", onAbort); resolve(); }, (e) => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}

export const imageExtent = (bounds: Bounds, crs: string | null) => crs ? [...bounds] : [bounds[0], -bounds[3], bounds[2], -bounds[1]];
const mapExtent = (bounds: Bounds, crs: string | null) => crs ? transformExtent(bounds, crs, world, 16) : imageExtent(bounds, null);
export const pixelFrame = (id: string) => `pixel:${id}`;

const imageLayer = (url: string, bounds: Bounds, crs: string | null, frame: string) =>
  new ImageLayer({ source: new ImageStatic({ url, imageExtent: imageExtent(bounds, crs), projection: crs ?? olProjectionFor(frame) }) });

async function preloadImage(url: string, signal: AbortSignal): Promise<{ width: number; height: number } | null> {
  if (typeof Image === "undefined") return null;
  const img = new Image();
  if (typeof img.decode !== "function") return null;
  img.src = url;
  const onAbort = () => img.removeAttribute("src");
  signal.addEventListener("abort", onAbort, { once: true });
  try { await img.decode(); } finally { signal.removeEventListener("abort", onAbort); }
  signal.throwIfAborted();
  return { width: img.naturalWidth, height: img.naturalHeight };
}

async function fetchPreview(project: string, path: string, signal: AbortSignal, bbox?: number[], crs?: string, size = 768): Promise<Preview> {
  const query = new URLSearchParams({ path, size: String(size) });
  if (bbox) { query.set("bbox", bbox.join(",")); query.set("bboxCrs", crs!); }
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/views/${bbox ? "window" : "overview"}?${query}`, { signal });
  if (!res.ok) throw Error((await res.json().catch(() => null))?.error ?? `影像视图加载失败 (${res.status})`);
  const data: Preview = await res.json();
  if (!validBounds(data.bbox) || typeof data.url !== "string" || !data.url.startsWith(`/api/files/${encodeURIComponent(project)}/`)) {
    throw Error("影像视图元数据无效");
  }
  return data;
}

const WINDOW_LRU_MAX = 16;

async function previewLayer(project: string, path: string, layerId: string, signal: AbortSignal): Promise<DisplayLayer> {
  const data = await fetchPreview(project, path, signal);
  if (data.crs) await ensureProjection(data.crs, signal);
  const frame = data.crs ? world : pixelFrame(layerId);
  const extent = mapExtent(data.bbox, data.crs);
  const group = new Group({ layers: [imageLayer(data.url, data.bbox, data.crs, frame)] });
  const lru = new Map<string, Preview>();
  let inFlight: AbortController | undefined, previous = "";

  const swapDetail = (next: ImageLayer<ImageStatic> | null) => {
    const old = group.getLayers().item(1);
    if (next) group.getLayers().push(next);
    if (old) { group.getLayers().remove(old); old.dispose(); }
  };

  return {
    frame, extent, layer: group,
    dispose() { inFlight?.abort(); lru.clear(); group.getLayers().forEach((l) => l.dispose()); group.dispose(); },
    async window(view, size) {
      inFlight?.abort(); inFlight = undefined;
      const cut = [Math.max(view[0], extent[0]), Math.max(view[1], extent[1]), Math.min(view[2], extent[2]), Math.min(view[3], extent[3])];
      if (cut[0] >= cut[2] || cut[1] >= cut[3] || (cut[2] - cut[0] >= (extent[2] - extent[0]) * 0.8 && cut[3] - cut[1] >= (extent[3] - extent[1]) * 0.8)) {
        swapDetail(null); previous = ""; return;
      }
      const bbox = data.crs ? transformExtent(cut, world, data.crs, 16) : [cut[0], -cut[3], cut[2], -cut[1]];
      const key = `${size},${bbox.join(",")}`;
      if (previous === key) return;
      const req = new AbortController();
      inFlight = req;
      let detail = lru.get(key);
      if (detail) { lru.delete(key); lru.set(key, detail); }
      else {
        detail = await fetchPreview(project, path, req.signal, bbox, data.crs ?? "pixel", size);
        if (req.signal.aborted || signal.aborted) return;
        await preloadImage(detail.url, req.signal).catch(() => null);
        if (req.signal.aborted || signal.aborted) return;
        lru.set(key, detail);
        if (lru.size > WINDOW_LRU_MAX) lru.delete(lru.keys().next().value!);
      }
      swapDetail(imageLayer(detail.url, detail.bbox, detail.crs, frame));
      previous = key;
    },
  };
}

export async function loadLayer(project: string, item: MapLayerItem, signal: AbortSignal): Promise<DisplayLayer> {
  const view = item.viewMetadata;
  const path = view?.path ?? item.filePath;
  if (!path) throw Error("缺少本地文件路径");
  const url = fileUrl(project, path);
  if ((item.kind === "view" || item.kind === "vector") && url === "#") throw Error("无效的文件路径");
  const crs = view?.crs ?? null;
  if (crs) await ensureProjection(crs, signal);

  if (item.kind === "view") {
    signal.throwIfAborted();
    const parentId = view?.parentAssetId ?? item.id;
    let bounds = view?.bbox;
    if (!bounds) {
      const dims = await preloadImage(url, signal);
      if (!dims || !(dims.width > 0 && dims.height > 0)) throw Error("影像尺寸无效");
      bounds = [0, 0, dims.width, dims.height];
    }
    const frame = crs ? world : pixelFrame(parentId);
    const layer = imageLayer(url, bounds, crs, frame);
    return { layer, extent: mapExtent(bounds, crs), frame, dispose: () => layer.dispose() };
  }
  if (item.kind === "vector") {
    if (!/\.(geojson|json)$/i.test(path)) throw Error("地图支持 GeoJSON 矢量文件");
    const res = await fetch(url, { signal });
    if (!res.ok) throw Error(`矢量文件加载失败 (${res.status})`);
    const json = await res.json();
    const legacy = json.crs?.properties?.name;
    const srcCrs = crs ?? (typeof legacy === "string" ? legacy.replace(/^urn:ogc:def:crs:EPSG::/i, "EPSG:") : "EPSG:4326");
    await ensureProjection(srcCrs, signal);
    const vector = new VectorSource({ features: new GeoJSON().readFeatures(json, { dataProjection: srcCrs, featureProjection: world }) });
    if (!vector.getExtent()?.every(Number.isFinite)) throw Error("矢量文件没有可显示的几何");
    const layer = new VectorLayer({ source: vector });
    return { layer, frame: world, extent: vector.getExtent()!, dispose: () => layer.dispose() };
  }
  return previewLayer(project, path, item.id, signal);
}

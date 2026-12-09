import { create } from "zustand";
import type { MapSettingsResponse, TiandituStyle, TiandituTokenSource } from "@/protocol/rest";

export type BasemapKind = "none" | "osm" | "tianditu";
export type OnlineMapStyle = "img" | "vec";
export type { TiandituStyle, TiandituTokenSource };
export type Bounds = [number, number, number, number];

export interface MapViewDetails {
  viewId: string; assetId: string; parentAssetId: string; path: string;
  width: number; height: number; bbox: Bounds; pixelWindow: Bounds;
  crs: string | null; frame: "pixel" | "projected" | "geographic";
}

export interface MapLayerItem {
  id: string; name: string; kind: "raster" | "vector" | "view";
  visible: boolean; opacity: number; order: number; filePath?: string; viewMetadata?: MapViewDetails;
}

export interface MapStoreState {
  layers: MapLayerItem[];
  focusedLayerId?: string;
  focusRevision: number;
  basemap: BasemapKind;
  onlineStyle: OnlineMapStyle;
  tiandituToken: string | null;
  tiandituTokenSource: TiandituTokenSource;
  tiandituStyle: TiandituStyle;
  defaultTiandituStyle: TiandituStyle;
  tiandituLoaded: boolean;
  focusBboxWgs84: Bounds | null;
  focusLayer(id: string): void;
  upsertLayer(layer: MapLayerItem): void;
  removeLayer(id: string): void;
  removeLayersByPath(path: string): void;
  clearLayers(): void;
  toggleLayer(id: string): void;
  setOpacity(id: string, opacity: number): void;
  reorderLayers(orderedIds: readonly string[]): void;
  setBasemap(basemap: BasemapKind): void;
  setOnlineStyle(style: OnlineMapStyle): void;
  setTiandituStyle(style: TiandituStyle): void;
  applyMapSettings(settings: MapSettingsResponse, options?: { syncDefaultStyle?: boolean }): void;
  focusBbox(bbox: Bounds | null): void;
  reset(): void;
  resetSettings(): void;
}

const envToken = () => { const raw = import.meta.env.VITE_TIANDITU_TOKEN; return typeof raw === "string" && raw.trim() ? raw.trim() : null; };
const clampOpacity = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1);
const initialToken = envToken();

export const useMapStore = create<MapStoreState>((set) => ({
  layers: [], focusRevision: 0, basemap: "none", onlineStyle: "img",
  tiandituToken: initialToken, tiandituTokenSource: initialToken ? "env" : "none",
  tiandituStyle: "img", defaultTiandituStyle: "img", tiandituLoaded: false, focusBboxWgs84: null,

  focusLayer: (id) => set((s) => ({ focusedLayerId: id, focusRevision: s.focusRevision + 1 })),
  upsertLayer: (layer) => set((s) => {
    const norm = { ...layer, opacity: clampOpacity(layer.opacity) };
    const layers = s.layers.some((x) => x.id === layer.id)
      ? s.layers.map((x) => (x.id === layer.id ? norm : x))
      : [...s.layers, norm];
    return { layers: layers.sort((a, b) => a.order - b.order) };
  }),
  removeLayer: (id) => set((s) => {
    const layers = s.layers.filter((x) => x.id !== id);
    const wasFocused = s.focusedLayerId === id;
    return { layers, focusedLayerId: wasFocused ? layers.at(-1)?.id : s.focusedLayerId, focusRevision: wasFocused || !layers.length ? s.focusRevision + 1 : s.focusRevision };
  }),
  removeLayersByPath: (path) => set((s) => {
    const layers = s.layers.filter((x) => x.filePath !== path && x.viewMetadata?.path !== path);
    if (layers.length === s.layers.length) return s;
    const keep = layers.some((x) => x.id === s.focusedLayerId);
    return { layers, focusedLayerId: keep ? s.focusedLayerId : layers.at(-1)?.id, focusRevision: s.focusRevision + 1 };
  }),
  clearLayers: () => set((s) => ({ layers: [], focusedLayerId: undefined, focusRevision: s.focusRevision + 1, focusBboxWgs84: null })),
  toggleLayer: (id) => set((s) => ({ layers: s.layers.map((x) => (x.id === id ? { ...x, visible: !x.visible } : x)) })),
  setOpacity: (id, opacity) => set((s) => ({ layers: s.layers.map((x) => (x.id === id ? { ...x, opacity: clampOpacity(opacity) } : x)) })),
  reorderLayers: (orderedIds) => set((s) => {
    const byId = new Map(s.layers.map((l) => [l.id, l]));
    const next: MapLayerItem[] = [];
    for (const id of orderedIds) { const l = byId.get(id); if (l) { next.push({ ...l, order: next.length }); byId.delete(id); } }
    for (const rem of byId.values()) next.push({ ...rem, order: next.length });
    return { layers: next };
  }),
  setBasemap: (basemap) => set({ basemap }),
  setOnlineStyle: (onlineStyle) => set({ onlineStyle }),
  setTiandituStyle: (tiandituStyle) => set({ tiandituStyle }),
  applyMapSettings: (settings, options) => set((s) => {
    const srv = settings.tiandituToken?.trim() || null;
    const fb = envToken();
    const token = srv ?? fb;
    const source: TiandituTokenSource = srv ? (settings.tiandituTokenSource === "config" ? "config" : "env") : fb ? "env" : "none";
    return {
      tiandituToken: token, tiandituTokenSource: source, defaultTiandituStyle: settings.tiandituStyle,
      tiandituStyle: options?.syncDefaultStyle || !s.tiandituLoaded ? settings.tiandituStyle : s.tiandituStyle,
      tiandituLoaded: true, basemap: !token && s.basemap === "tianditu" ? "none" : s.basemap,
    };
  }),
  focusBbox: (focusBboxWgs84) => set({ focusBboxWgs84 }),
  reset: () => set((s) => ({ layers: [], focusedLayerId: undefined, focusRevision: 0, basemap: "none", onlineStyle: "img", tiandituStyle: s.defaultTiandituStyle, focusBboxWgs84: null })),
  resetSettings: () => { const fb = envToken(); set({ tiandituToken: fb, tiandituTokenSource: fb ? "env" : "none", tiandituStyle: "img", defaultTiandituStyle: "img", tiandituLoaded: false }); },
}));

export const validBounds = (v: unknown): v is Bounds => Array.isArray(v) && v.length === 4 && v.every(Number.isFinite);

export function openMapView(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const v = details as MapViewDetails;
  if (
    ![v.viewId, v.assetId, v.parentAssetId, v.path].every((k) => typeof k === "string" && k.length > 0) ||
    !validBounds(v.bbox) || !validBounds(v.pixelWindow) || !v.width || !v.height ||
    !["pixel", "geographic", "projected"].includes(v.frame) || !(v.crs === null || /^EPSG:\d+$/.test(v.crs))
  ) return false;
  const s = useMapStore.getState();
  s.upsertLayer({
    id: v.assetId, name: v.path.split("/").at(-1)!, kind: "view", filePath: v.path, viewMetadata: v,
    visible: true, opacity: 1, order: s.layers.find((l) => l.id === v.assetId)?.order ?? s.layers.length,
  });
  s.focusLayer(v.assetId);
  return true;
}

const FILE_KIND_RULES: ReadonlyArray<[RegExp, MapLayerItem["kind"]]> = [
  [/\.(geojson|json)$/i, "vector"],
  [/\.(png|jpe?g|webp|bmp|gif)$/i, "view"],
  [/\.tiff?$/i, "raster"],
];

export function openMapFile(path: string): "opened" | "unsupported" {
  const kind = FILE_KIND_RULES.find(([rx]) => rx.test(path))?.[1];
  if (!kind) return "unsupported";
  const s = useMapStore.getState();
  const id = `file:${path}`;
  s.upsertLayer({ id, name: path.split("/").at(-1) ?? path, kind, filePath: path, visible: true, opacity: 1, order: s.layers.find((l) => l.id === id)?.order ?? s.layers.length });
  s.focusLayer(id);
  return "opened";
}

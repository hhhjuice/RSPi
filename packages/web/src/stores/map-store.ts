import type { GeoAsset } from "@rspi/protocol";
import { create } from "zustand";
import type { MapSettingsResponse, TiandituStyle, TiandituTokenSource } from "@/protocol/rest";
import { useAssetStore } from "./asset-store";

export type BasemapKind = "none" | "osm" | "tianditu";
export type OnlineMapStyle = "img" | "vec";
export type { TiandituStyle, TiandituTokenSource };

function envTiandituToken(): string | null {
  const raw = import.meta.env.VITE_TIANDITU_TOKEN;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export interface MapLayerItem {
  id: string;
  assetId?: string;
  name: string;
  kind: "raster" | "vector" | "view";
  visible: boolean;
  opacity: number;
  order: number;
  asset?: GeoAsset;
  viewMetadata?: MapViewDetails;
}

export interface MapStoreState {
  layers: MapLayerItem[];
  focusedLayerId?: string;
  focusRevision: number;
  focusLayer(id: string): void;
  basemap: BasemapKind;
  onlineStyle: OnlineMapStyle;
  tiandituToken: string | null;
  tiandituTokenSource: TiandituTokenSource;
  tiandituStyle: TiandituStyle;
  defaultTiandituStyle: TiandituStyle;
  tiandituLoaded: boolean;
  focusBboxWgs84: [number, number, number, number] | null;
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
  focusBbox(bbox: [number, number, number, number] | null): void;
  reset(): void;
  resetSettings(): void;
}

function clampOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

const initialEnvToken = envTiandituToken();

export const useMapStore = create<MapStoreState>((set) => ({
  layers: [],
  basemap: "none",
  onlineStyle: "img",
  tiandituToken: initialEnvToken,
  tiandituTokenSource: initialEnvToken ? "env" : "none",
  tiandituStyle: "img",
  defaultTiandituStyle: "img",
  tiandituLoaded: false,
  focusBboxWgs84: null,

  focusRevision: 0,
  focusLayer(id) {
    set((state) => ({ focusedLayerId: id, focusRevision: state.focusRevision + 1 }));
  },

  upsertLayer(layer) {
    set((state) => {
      const normalized = { ...layer, opacity: clampOpacity(layer.opacity) };
      const exists = state.layers.some((item) => item.id === layer.id);
      const layers = exists
        ? state.layers.map((item) => (item.id === layer.id ? normalized : item))
        : [...state.layers, normalized];
      return { layers: layers.sort((a, b) => a.order - b.order) };
    });
  },

  removeLayer(id) {
    set((state) => {
      const layers = state.layers.filter((item) => item.id !== id);
      const wasFocused = state.focusedLayerId === id;
      const nextFocused = wasFocused ? layers.at(-1)?.id : state.focusedLayerId;
      return {
        layers,
        focusedLayerId: nextFocused,
        focusRevision: wasFocused || layers.length === 0 ? state.focusRevision + 1 : state.focusRevision,
      };
    });
  },

  removeLayersByPath(path) {
    set((state) => {
      const layers = state.layers.filter(
        (item) => item.asset?.localPath !== path && item.viewMetadata?.path !== path,
      );
      if (layers.length === state.layers.length) return state;
      const focusedStillPresent = layers.some((item) => item.id === state.focusedLayerId);
      return {
        layers,
        focusedLayerId: focusedStillPresent ? state.focusedLayerId : layers.at(-1)?.id,
        focusRevision: state.focusRevision + 1,
      };
    });
  },

  clearLayers() {
    set((state) => ({
      layers: [],
      focusedLayerId: undefined,
      focusRevision: state.focusRevision + 1,
      focusBboxWgs84: null,
    }));
  },

  toggleLayer(id) {
    set((state) => ({
      layers: state.layers.map((item) => (item.id === id ? { ...item, visible: !item.visible } : item)),
    }));
  },

  setOpacity(id, opacity) {
    const clamped = clampOpacity(opacity);
    set((state) => ({
      layers: state.layers.map((item) => (item.id === id ? { ...item, opacity: clamped } : item)),
    }));
  },

  reorderLayers(orderedIds) {
    set((state) => {
      const byId = new Map(state.layers.map((layer) => [layer.id, layer]));
      const reordered: MapLayerItem[] = [];
      for (const id of orderedIds) {
        const layer = byId.get(id);
        if (layer) {
          reordered.push({ ...layer, order: reordered.length });
          byId.delete(id);
        }
      }
      for (const remaining of byId.values()) {
        reordered.push({ ...remaining, order: reordered.length });
      }
      return { layers: reordered };
    });
  },

  setBasemap(basemap) {
    set({ basemap });
  },

  setOnlineStyle(style) {
    set({ onlineStyle: style });
  },

  setTiandituStyle(style) {
    set({ tiandituStyle: style });
  },

  applyMapSettings(settings, options) {
    set((state) => {
      const serverToken = settings.tiandituToken?.trim() || null;
      const fallbackToken = envTiandituToken();
      const effectiveToken = serverToken ?? fallbackToken;
      const effectiveSource: TiandituTokenSource = serverToken
        ? settings.tiandituTokenSource === "config"
          ? "config"
          : "env"
        : fallbackToken
          ? "env"
          : "none";
      const nextStyle =
        options?.syncDefaultStyle || !state.tiandituLoaded
          ? settings.tiandituStyle
          : state.tiandituStyle;
      const nextBasemap = !effectiveToken && state.basemap === "tianditu" ? "none" : state.basemap;
      return {
        tiandituToken: effectiveToken,
        tiandituTokenSource: effectiveSource,
        defaultTiandituStyle: settings.tiandituStyle,
        tiandituStyle: nextStyle,
        tiandituLoaded: true,
        basemap: nextBasemap,
      };
    });
  },

  focusBbox(bbox) {
    set({ focusBboxWgs84: bbox });
  },

  reset() {
    set((state) => ({
      layers: [],
      focusedLayerId: undefined,
      focusRevision: 0,
      basemap: "none",
      onlineStyle: "img",
      tiandituStyle: state.defaultTiandituStyle,
      focusBboxWgs84: null,
    }));
  },

  resetSettings() {
    const fallback = envTiandituToken();
    set({
      tiandituToken: fallback,
      tiandituTokenSource: fallback ? "env" : "none",
      tiandituStyle: "img",
      defaultTiandituStyle: "img",
      tiandituLoaded: false,
    });
  },
}));

export type Bounds = [number, number, number, number];
export interface MapViewDetails {
  viewId: string;
  assetId: string;
  parentAssetId: string;
  path: string;
  width: number;
  height: number;
  bbox: Bounds;
  pixelWindow: Bounds;
  crs: string | null;
  frame: "pixel" | "projected" | "geographic";
}

export function validBounds(value: unknown): value is Bounds {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);
}

export function openMapView(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const view = details as MapViewDetails;
  if (
    ![view.viewId, view.assetId, view.parentAssetId, view.path].every(
      (key) => typeof key === "string" && key.length > 0,
    ) ||
    !validBounds(view.bbox) ||
    !validBounds(view.pixelWindow) ||
    !view.width ||
    !view.height ||
    !["pixel", "geographic", "projected"].includes(view.frame) ||
    !(view.crs === null || /^EPSG:\d+$/.test(view.crs))
  )
    return false;
  const state = useMapStore.getState();
  const id = view.assetId;
  state.upsertLayer({
    id,
    assetId: id,
    name: view.path.split("/").at(-1)!,
    kind: "view",
    viewMetadata: view,
    visible: true,
    opacity: 1,
    order: state.layers.find((layer) => layer.id === id)?.order ?? state.layers.length,
  });
  state.focusLayer(id);
  return true;
}

export function openMapAsset(asset: GeoAsset): boolean {
  if (!asset.localPath || !["raster", "vector", "image"].includes(asset.kind)) return false;
  const state = useMapStore.getState();
  const id = asset.assetId;
  state.upsertLayer({
    id,
    assetId: id,
    asset,
    name: asset.localPath.split("/").at(-1)!,
    kind: asset.kind === "image" ? "view" : asset.kind === "vector" ? "vector" : "raster",
    visible: true,
    opacity: 1,
    order: state.layers.find((layer) => layer.id === id)?.order ?? state.layers.length,
  });
  state.focusLayer(id);
  return true;
}

export function openMapFile(path: string): "opened" | "needs_inspect" | "unsupported" {
  const existing = useAssetStore.getState().assets.find((asset) => asset.localPath === path);
  if (existing && openMapAsset(existing)) return "opened";

  const name = path.split("/").at(-1) ?? path;
  const state = useMapStore.getState();
  const id = `file:${path}`;

  if (/\.(geojson|json)$/i.test(path)) {
    state.upsertLayer({
      id,
      name,
      kind: "vector",
      asset: { assetId: id, kind: "vector", localPath: path },
      visible: true,
      opacity: 1,
      order: state.layers.find((layer) => layer.id === id)?.order ?? state.layers.length,
    });
    state.focusLayer(id);
    return "opened";
  }

  if (/\.(png|jpe?g|webp|bmp|gif)$/i.test(path)) {
    state.upsertLayer({
      id,
      name,
      kind: "view",
      asset: { assetId: id, kind: "image", localPath: path },
      visible: true,
      opacity: 1,
      order: state.layers.find((layer) => layer.id === id)?.order ?? state.layers.length,
    });
    state.focusLayer(id);
    return "opened";
  }

  if (/\.(tiff?|img|jp2|nc|hdf5?|h5)$/i.test(path)) {
    return "needs_inspect";
  }

  return "unsupported";
}

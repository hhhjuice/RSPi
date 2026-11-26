import { create } from "zustand";

export type BasemapKind = "none" | "osm" | "tianditu";

export interface MapLayerItem {
  id: string;
  assetId?: string;
  name: string;
  kind: "raster" | "vector" | "view";
  visible: boolean;
  opacity: number;
  order: number;
  viewMetadata?: unknown;
}

export interface MapStoreState {
  layers: MapLayerItem[];
  basemap: BasemapKind;
  focusBboxWgs84: [number, number, number, number] | null;
  upsertLayer(layer: MapLayerItem): void;
  removeLayer(id: string): void;
  toggleLayer(id: string): void;
  setOpacity(id: string, opacity: number): void;
  reorderLayers(orderedIds: readonly string[]): void;
  setBasemap(basemap: BasemapKind): void;
  focusBbox(bbox: [number, number, number, number] | null): void;
  reset(): void;
}

function clampOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

export const useMapStore = create<MapStoreState>((set) => ({
  layers: [],
  basemap: "none",
  focusBboxWgs84: null,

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
    set((state) => ({
      layers: state.layers.filter((item) => item.id !== id),
    }));
  },

  toggleLayer(id) {
    set((state) => ({
      layers: state.layers.map((item) =>
        item.id === id ? { ...item, visible: !item.visible } : item,
      ),
    }));
  },

  setOpacity(id, opacity) {
    const clamped = clampOpacity(opacity);
    set((state) => ({
      layers: state.layers.map((item) =>
        item.id === id ? { ...item, opacity: clamped } : item,
      ),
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

  focusBbox(bbox) {
    set({ focusBboxWgs84: bbox });
  },

  reset() {
    set({
      layers: [],
      basemap: "none",
      focusBboxWgs84: null,
    });
  },
}));

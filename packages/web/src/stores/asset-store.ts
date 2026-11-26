import type { GeoAsset, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";

export interface AssetFilter {
  kind?: GeoAsset["kind"];
  q?: string;
}

export interface AssetStoreState {
  assets: GeoAsset[];
  assetsById: Record<string, GeoAsset>;
  selectedAssetId: string | null;
  filter: AssetFilter;
  hydrateAssets(assets: readonly GeoAsset[]): void;
  upsertAsset(asset: GeoAsset): void;
  applyEntry(entry: SessionEntry): void;
  selectAsset(assetId: string | null): void;
  setFilter(patch: Partial<AssetFilter>): void;
  reset(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const useAssetStore = create<AssetStoreState>((set) => ({
  assets: [],
  assetsById: {},
  selectedAssetId: null,
  filter: {},

  hydrateAssets(assets) {
    const assetsById: Record<string, GeoAsset> = {};
    for (const asset of assets) {
      assetsById[asset.assetId] = asset;
    }
    set((state) => ({
      assets: [...assets],
      assetsById,
      selectedAssetId:
        state.selectedAssetId && assetsById[state.selectedAssetId] ? state.selectedAssetId : null,
    }));
  },

  upsertAsset(asset) {
    set((state) => {
      const exists = Boolean(state.assetsById[asset.assetId]);
      const assets = exists
        ? state.assets.map((item) => (item.assetId === asset.assetId ? asset : item))
        : [...state.assets, asset];
      return {
        assets,
        assetsById: { ...state.assetsById, [asset.assetId]: asset },
      };
    });
  },

  applyEntry(entry) {
    if (entry.type !== "custom" || entry.customType !== "rspi-asset" || !isObject(entry.data)) {
      return;
    }
    const asset = entry.data as unknown as GeoAsset;
    if (typeof asset.assetId !== "string" || typeof asset.kind !== "string") return;
    useAssetStore.getState().upsertAsset(asset);
  },

  selectAsset(assetId) {
    set({ selectedAssetId: assetId });
  },

  setFilter(patch) {
    set((state) => ({ filter: { ...state.filter, ...patch } }));
  },

  reset() {
    set({
      assets: [],
      assetsById: {},
      selectedAssetId: null,
      filter: {},
    });
  },
}));

import type { GeoAsset, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";

import { currentRevision, reconcileRecord, reconcileRows, type ProjectRevision } from "./project-revision";

export interface AssetFilter {
  kind?: GeoAsset["kind"];
  q?: string;
}

export interface AssetStoreState {
  assets: GeoAsset[];
  assetsById: Record<string, GeoAsset>;
  selectedAssetId: string | null;
  filter: AssetFilter;
  hydrateAssets(assets: readonly GeoAsset[], revision?: ProjectRevision): void;
  upsertAsset(asset: GeoAsset, revision?: ProjectRevision): void;
  applyEntry(entry: SessionEntry, revision?: ProjectRevision): void;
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

  hydrateAssets(assets, revision) {
    set(state => {
      const rows = reconcileRows(revision ? state.assets : [], assets, asset => asset.assetId, revision ?? currentRevision());
      const assetsById = Object.fromEntries(rows.map(asset => [asset.assetId, asset]));
      return {
        assets: rows, assetsById,
        selectedAssetId: state.selectedAssetId && assetsById[state.selectedAssetId] ? state.selectedAssetId : null,
      };
    });
  },

  upsertAsset(asset, revision = currentRevision()) {
    set(state => {
      const existing = state.assetsById[asset.assetId];
      const accepted = reconcileRecord(existing, asset, revision);
      if (accepted === existing) return state;
      return {
        assets: existing ? state.assets.map(a => a === existing ? accepted : a) : [...state.assets, accepted],
        assetsById: { ...state.assetsById, [asset.assetId]: accepted },
      };
    });
  },

  applyEntry(entry, revision) {
    if (entry.type !== "custom" || entry.customType !== "rspi-asset" || !isObject(entry.data)) {
      return;
    }
    const asset = entry.data as unknown as GeoAsset;
    if (typeof asset.assetId !== "string" || typeof asset.kind !== "string") return;
    useAssetStore.getState().upsertAsset(asset, revision);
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

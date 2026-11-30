import type { GeoAsset } from "@rspi/protocol";
import { useCallback, useMemo, useState } from "react";
import { AlertCircle, AtSign, MapPin, Search } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useAssetStore } from "@/stores/asset-store";
import { openMapAsset, useMapStore } from "@/stores/map-store";
import { useSessionStore } from "@/stores/session-store";
import { useResource } from "./use-resource";

export const assetKinds: Record<GeoAsset["kind"], string> = {
  raster: "栅格",
  vector: "矢量",
  image: "图像",
  table: "表格",
  report: "报告",
  other: "其他",
};

const ROLE_LABELS: Record<string, string> = {
  quantitative: "定量分析",
  categorical: "分类数据",
  display_only: "仅可视化",
  metadata: "元数据",
};

function assetMetadata(asset: GeoAsset) {
  return {
    坐标系: asset.spatial?.crs ?? "—",
    波段: [asset.spectral?.bandCount && `${asset.spectral.bandCount} 波段`, asset.spectral?.dtype]
      .filter(Boolean)
      .join(" · ") || "—",
    尺寸:
      asset.spatial?.width && asset.spatial?.height
        ? `${asset.spatial.width} × ${asset.spatial.height}`
        : "—",
    用途: asset.dataRole ? (ROLE_LABELS[asset.dataRole] ?? asset.dataRole) : "—",
    路径: asset.localPath ?? "远程数据",
  };
}

function assetSummary(asset: GeoAsset) {
  const { spatial, spectral } = asset;
  return [
    assetKinds[asset.kind],
    spatial?.crs,
    spatial?.width && spatial?.height ? `${spatial.width} × ${spatial.height}` : undefined,
    spectral?.bandCount ? `${spectral.bandCount} 波段` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function AssetPanel({
  projectId,
  onReference,
  onMap,
}: {
  projectId: string;
  onReference?: (id: string) => void;
  onMap?: () => void;
}) {
  const { assets, selectedAssetId, selectAsset, filter, setFilter } = useAssetStore();
  const refreshAssets = useSessionStore((s) => s.refreshAssets);
  const [query, setQuery] = useState("");

  const read = useCallback(async () => {
    await refreshAssets(projectId);
    return true;
  }, [projectId, refreshAssets]);
  const { data, error, reload } = useResource(read);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return assets.filter((a) => {
      if (filter.kind && a.kind !== filter.kind) return false;
      if (!q) return true;
      return (
        a.assetId.toLowerCase().includes(q) ||
        (a.localPath?.toLowerCase().includes(q) ?? false) ||
        (a.spatial?.crs?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [assets, filter.kind, query]);

  const filterChips: ReadonlyArray<{ id?: GeoAsset["kind"]; label: string }> = [
    { label: "全部" },
    { id: "raster", label: "栅格" },
    { id: "vector", label: "矢量" },
    { id: "image", label: "图像" },
    { id: "report", label: "报告" },
  ];

  return (
    <div className="panel-body">
      <div className="flex flex-col gap-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索"
            aria-label="搜索资产"
            className="pl-10"
          />
        </div>

        <div className="flex flex-wrap items-center gap-6" role="group" aria-label="资产类型筛选">
          {filterChips.map((chip) => {
            const active = (filter.kind ?? undefined) === chip.id;
            return (
              <button
                key={chip.label}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter({ kind: chip.id })}
                className={cn(
                  "h-8 text-sm transition-colors cursor-pointer focus-visible:outline-none focus-visible:text-foreground",
                  active
                    ? "font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
          <AlertCircle className="text-destructive" />
          <span className="min-w-0 flex-1">{error}</span>
          <Button variant="ghost" size="xs" onClick={reload}>
            重试
          </Button>
        </div>
      )}

      {!visible.length ? (
        !error && (
          <p className="text-sm text-muted-foreground">{data ? "暂无数据资产" : "正在读取…"}</p>
        )
      ) : (
        <ul className="-mx-3 flex flex-col gap-1">
          {visible.map((asset) => {
            const isSelected = asset.assetId === selectedAssetId;
            const title = asset.localPath?.split("/").at(-1) ?? asset.assetId;
            const canMap =
              Boolean(asset.localPath && ["raster", "vector", "image"].includes(asset.kind)) ||
              Boolean(asset.spatial?.bboxWgs84);

            return (
              <li
                key={asset.assetId}
                data-active={isSelected}
                className="group rounded-xl px-3 py-3 transition-colors hover:bg-fill data-[active=true]:bg-fill"
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-expanded={isSelected}
                    title={asset.assetId}
                    onClick={() => selectAsset(isSelected ? null : asset.assetId)}
                    className="min-w-0 flex-1 text-left cursor-pointer focus-visible:outline-none"
                  >
                    <div className="truncate text-sm font-medium text-foreground">{title}</div>
                    <div className="truncate text-sm text-muted-foreground">{assetSummary(asset)}</div>
                  </button>
                  <div className={cn("flex shrink-0 items-center gap-1", onMap && "reveal")}>
                    <Button size="xs" variant="ghost" onClick={() => onReference?.(asset.assetId)}>
                      <AtSign />
                      引用
                    </Button>
                    {canMap && onMap && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          selectAsset(asset.assetId);
                          if (!openMapAsset(asset) && asset.spatial?.bboxWgs84) {
                            useMapStore.getState().focusBbox(asset.spatial.bboxWgs84);
                          }
                          onMap();
                        }}
                      >
                        <MapPin />
                        定位
                      </Button>
                    )}
                  </div>
                </div>

                {isSelected && (
                  <dl className="metadata-grid mt-4 pl-3">
                    {Object.entries(assetMetadata(asset)).map(([label, value]) => (
                      <div key={label} className="contents">
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

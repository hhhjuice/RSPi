import type { GeoAsset } from "@rspi/protocol";
import { AtSign, ChevronDown, ChevronRight, Database, MapPin, Search } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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

export function AssetPanel({
  projectId,
  onReference,
  onMap,
}: {
  projectId: string;
  onReference?: (id: string) => void;
  onMap: () => void;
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
      {/* Search + Filter pills */}
      <div className="space-y-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索资产名称、路径或坐标系…"
            aria-label="搜索资产"
            className="h-8.5 w-full rounded-xl border border-border bg-surface pl-8.5 pr-3 text-[12.5px] text-foreground placeholder:text-subtle-foreground shadow-2xs focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/15"
          />
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="资产类型筛选">
          {filterChips.map((chip) => {
            const active = (filter.kind ?? undefined) === chip.id;
            return (
              <button
                key={chip.label}
                type="button"
                onClick={() => setFilter({ kind: chip.id })}
                className={cn(
                  "rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-all cursor-pointer",
                  active
                    ? "bg-primary text-primary-foreground shadow-2xs"
                    : "bg-surface text-muted-foreground border border-border hover:text-foreground",
                )}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50/75 p-3 text-xs text-red-700">
          {error}{" "}
          <button type="button" onClick={reload} className="ml-1 underline cursor-pointer">
            重试
          </button>
        </div>
      )}

      {!visible.length ? (
        !error && (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-10 text-center">
            <Database className="h-6 w-6 text-subtle-foreground/70" />
            <p className="text-xs text-muted-foreground">
              {data ? "暂无匹配的数据资产" : "正在读取数据资产…"}
            </p>
          </div>
        )
      ) : (
        <div className="space-y-2.5">
          {visible.map((asset) => {
            const isSelected = asset.assetId === selectedAssetId;
            const title = asset.localPath?.split("/").at(-1) ?? asset.assetId;
            const canMap =
              Boolean(asset.localPath && ["raster", "vector", "image"].includes(asset.kind)) ||
              Boolean(asset.spatial?.bboxWgs84);

            return (
              <div
                key={asset.assetId}
                className={cn(
                  "overflow-hidden rounded-2xl border bg-surface transition-all shadow-card",
                  isSelected ? "border-primary/45 ring-2 ring-primary/12" : "border-border hover:border-border-strong",
                )}
              >
                <div className="p-3.5 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => selectAsset(isSelected ? null : asset.assetId)}
                      className="flex min-w-0 flex-1 items-start gap-2 text-left cursor-pointer"
                    >
                      {isSelected ? (
                        <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                      ) : (
                        <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-subtle-foreground" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-semibold text-foreground" title={title}>
                          {title}
                        </div>
                        <div className="truncate text-[11px] text-subtle-foreground" title={asset.localPath}>
                          {asset.localPath ?? asset.assetId}
                        </div>
                      </div>
                    </button>
                    <Badge variant="default" className="shrink-0">
                      {assetKinds[asset.kind]}
                    </Badge>
                  </div>

                  {/* Quick spatial summary chips */}
                  {(asset.spatial?.crs || asset.spatial?.width || asset.spectral?.bandCount) && (
                    <div className="flex flex-wrap gap-1.5 pl-5.5">
                      {asset.spatial?.crs && (
                        <Badge variant="secondary" className="font-mono text-[10.5px]">
                          {asset.spatial.crs}
                        </Badge>
                      )}
                      {asset.spatial?.width && asset.spatial?.height && (
                        <Badge variant="secondary" className="tabular-nums text-[10.5px]">
                          {asset.spatial.width} × {asset.spatial.height}
                        </Badge>
                      )}
                      {asset.spectral?.bandCount && (
                        <Badge variant="secondary" className="text-[10.5px]">
                          {asset.spectral.bandCount} 波段
                        </Badge>
                      )}
                    </div>
                  )}

                  {/* Actions */}
                  <div className="flex items-center justify-between gap-2 pl-5.5 pt-0.5">
                    <span className="font-mono text-[10.5px] text-subtle-foreground">
                      {asset.assetId}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button size="xs" variant="ghost" onClick={() => onReference?.(asset.assetId)}>
                        <AtSign className="h-3 w-3" />
                        引用
                      </Button>
                      {canMap && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            selectAsset(asset.assetId);
                            if (!openMapAsset(asset) && asset.spatial?.bboxWgs84) {
                              useMapStore.getState().focusBbox(asset.spatial.bboxWgs84);
                            }
                            onMap();
                          }}
                        >
                          <MapPin className="h-3 w-3 text-primary" />
                          定位
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {isSelected && (
                  <div className="border-t border-border/80 bg-background/50 px-4 py-3">
                    <dl className="metadata-grid">
                      {Object.entries(assetMetadata(asset)).map(([label, value]) => (
                        <div key={label} className="contents">
                          <dt>{label}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

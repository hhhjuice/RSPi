import type { GeoAsset } from "@rspi/protocol";
import { useCallback } from "react";
import { Button } from "@/components/ui/button";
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

function assetMetadata(asset: GeoAsset) {
  return {
    CRS: asset.spatial?.crs ?? "—",
    波段: [asset.spectral?.bandCount, asset.spectral?.dtype].filter(Boolean).join(" · ") || "—",
    尺寸:
      asset.spatial?.width && asset.spatial?.height
        ? `${asset.spatial.width} × ${asset.spatial.height}`
        : "—",
    远程句柄:
      Object.values(asset.remoteRefs ?? {})
        .map((ref) => `${ref.server} · ${ref.handle} (${ref.status})`)
        .join("、") || "—",
    来源:
      [asset.producedBy?.tool, asset.producedBy?.stepId, asset.producedBy?.toolCallId]
        .filter(Boolean)
        .join(" · ") || "—",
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
  const read = useCallback(async () => {
    await refreshAssets(projectId);
    return true;
  }, [projectId, refreshAssets]);
  const { data, error, reload } = useResource(read);
  const selected = assets.find((a) => a.assetId === selectedAssetId);
  const visible = assets.filter((a) => !filter.kind || a.kind === filter.kind);
  return (
    <div className="panel-body">
      <div className="panel-heading">
        <h2>资产账本</h2>
        <select
          aria-label="资产类型"
          value={filter.kind ?? ""}
          onChange={(e) => setFilter({ kind: (e.target.value || undefined) as GeoAsset["kind"] | undefined })}
        >
          <option value="">全部类型</option>
          {Object.entries(assetKinds).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error} <button onClick={reload}>重试</button></p>}
      {!visible.length ? (
        !error && <p className="panel-hint">{data ? "暂无匹配资产" : "正在加载资产…"}</p>
      ) : (
        <div className="overflow-auto">
          <table className="asset-table">
            <thead>
              <tr>
                <th>ID / 文件</th>
                <th>类型</th>
                <th>操作</th>
                {["CRS", "波段", "尺寸", "远程句柄", "来源"].map((label) => (
                  <th key={label}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((a) => (
                <tr key={a.assetId} data-selected={a.assetId === selectedAssetId}>
                  <td>
                    <button
                      className="max-w-40 truncate font-mono text-primary font-semibold"
                      title={a.assetId}
                      onClick={() => selectAsset(a.assetId)}
                    >
                      {a.assetId}
                    </button>
                    <div className="max-w-40 truncate text-muted-foreground" title={a.localPath}>
                      {a.localPath ?? "远程资产"}
                    </div>
                  </td>
                  <td>{assetKinds[a.kind]}</td>
                  <td>
                    <div className="flex items-center">
                      <Button size="xs" variant="ghost" onClick={() => onReference?.(a.assetId)}>
                        引用
                      </Button>
                      {((a.localPath && ["raster", "vector", "image"].includes(a.kind)) ||
                        a.spatial?.bboxWgs84) && (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            selectAsset(a.assetId);
                            if (!openMapAsset(a) && a.spatial?.bboxWgs84)
                              useMapStore.getState().focusBbox(a.spatial.bboxWgs84);
                            onMap();
                          }}
                        >
                          定位
                        </Button>
                      )}
                    </div>
                  </td>
                  {Object.entries(assetMetadata(a)).map(([label, value]) => (
                    <td key={label} title={value}>
                      <div className="max-w-48 truncate">{value}</div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected && (
        <section className="panel-section">
          <h3>{selected.assetId} · 资产详情</h3>
          <dl className="metadata-grid">
            <dt>路径</dt>
            <dd>{selected.localPath ?? "—"}</dd>
            {Object.entries(assetMetadata(selected)).map(([label, value]) => (
              <div key={label} className="contents">
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </div>
  );
}

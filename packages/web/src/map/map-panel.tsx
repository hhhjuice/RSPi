import "ol/ol.css";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import TileLayer from "ol/layer/Tile.js";
import OSM from "ol/source/OSM.js";
import XYZ from "ol/source/XYZ.js";
import { transformExtent } from "ol/proj.js";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  ImagePlus,
  Layers,
  MapPin,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import {
  openMapAsset,
  openMapFile,
  useMapStore,
  type BasemapKind,
  type MapLayerItem,
} from "@/stores/map-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { loadLayer, world, type DisplayLayer } from "./sources";

interface Slot {
  item: MapLayerItem;
  request: AbortController;
  display?: DisplayLayer;
}

const LAYER_KIND_LABEL: Record<MapLayerItem["kind"], string> = {
  raster: "栅格",
  vector: "矢量",
  view: "视图",
};

function mountMap(
  target: HTMLElement,
  project: string,
  onFrame: (frame: string) => void,
  notify: (id: string, error?: string) => void,
) {
  const gl = document.createElement("canvas").getContext("webgl2");
  const webgl = !!gl;
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  const base = new TileLayer({ zIndex: -1 });
  const map = new OlMap({ target, layers: [base], view: new View({ center: [0, 0], zoom: 1 }) });
  const slots = new Map<string, Slot>();
  let frame = world;
  let focused: Slot | undefined;
  let revision = -1;
  let focusBounds: number[] | null = null;
  let basemap: string | undefined;
  const report = (id: string, error: unknown) =>
    notify(id, error instanceof Error ? error.message : String(error));

  function refresh() {
    const state = useMapStore.getState();
    const requested = slots.get(state.focusedLayerId ?? "");
    const selected = requested?.display
      ? requested
      : [...slots.values()].reverse().find((slot) => slot.display);

    if (!selected && state.layers.length === 0) {
      focused = undefined;
      focusBounds = null;
      if (frame !== world) {
        frame = world;
        onFrame(world);
        map.setView(new View({ projection: world, center: [0, 0], zoom: 1 }));
      }
    } else if (selected?.display && (selected !== focused || revision !== state.focusRevision)) {
      revision = state.focusRevision;
      focused = selected;
      const display = selected.display;
      if (frame !== display.frame) {
        frame = display.frame;
        onFrame(frame);
        map.setView(
          new View({
            projection: frame,
            center: [0, 0],
            zoom: 1,
            maxZoom: 30,
            maxResolution:
              frame === world
                ? undefined
                : Math.max(
                    1,
                    (display.extent[2] - display.extent[0]) / 64,
                    (display.extent[3] - display.extent[1]) / 64,
                  ),
          }),
        );
      }
      map.getView().fit(display.extent, { size: map.getSize(), padding: [36, 36, 36, 36], maxZoom: 20 });
    }

    for (const item of state.layers) {
      const display = slots.get(item.id)?.display;
      if (!display) continue;
      display.layer.setVisible(item.visible && display.frame === frame);
      display.layer.setOpacity(item.opacity);
      display.layer.setZIndex(item.order + 1);
    }
    base.setVisible(frame === world);
    if (state.basemap !== basemap) {
      basemap = state.basemap;
      const key = import.meta.env.VITE_TIANDITU_TOKEN;
      base.setSource(
        basemap === "osm"
          ? new OSM()
          : basemap === "tianditu" && key
            ? new XYZ({
                url:
                  "https://t{0-7}.tianditu.gov.cn/DataServer?T=vec_w&x={x}&y={y}&l={z}&tk=" +
                  encodeURIComponent(key),
                attributions: "天地图",
                maxZoom: 18,
                crossOrigin: "anonymous",
              })
            : null,
      );
    }
    if (frame === world && state.focusBboxWgs84 && state.focusBboxWgs84 !== focusBounds) {
      focusBounds = state.focusBboxWgs84;
      map
        .getView()
        .fit(transformExtent(focusBounds, "EPSG:4326", world), { padding: [24, 24, 24, 24], maxZoom: 20 });
    }
  }

  function remove(slot: Slot) {
    slot.request.abort();
    if (slot.display) {
      map.removeLayer(slot.display.layer);
      slot.display.dispose();
    }
    if (focused === slot) focused = undefined;
    slots.delete(slot.item.id);
    notify(slot.item.id);
  }

  function sync() {
    const items = useMapStore.getState().layers;
    for (const slot of slots.values()) {
      const next = items.find((item) => item.id === slot.item.id);
      if (!next || next.asset !== slot.item.asset || next.viewMetadata !== slot.item.viewMetadata)
        remove(slot);
    }
    for (const item of items) {
      if (slots.has(item.id)) continue;
      const slot: Slot = { item, request: new AbortController() };
      slots.set(item.id, slot);
      const load = async (direct: boolean) => {
        try {
          const display = await loadLayer(project, item, slot.request.signal, direct);
          if (slot.request.signal.aborted) {
            display.dispose();
            return;
          }
          slot.display = display;
          map.addLayer(display.layer);
          const source =
            "getSource" in display.layer && typeof display.layer.getSource === "function"
              ? display.layer.getSource()
              : null;
          if (direct && source && item.kind === "raster")
            source.once("tileloaderror", () => {
              if (slot.request.signal.aborted || slot.display !== display) return;
              map.removeLayer(display.layer);
              display.dispose();
              slot.display = undefined;
              void load(false);
            });
          refresh();
        } catch (e) {
          if (!slot.request.signal.aborted) report(item.id, e);
        }
      };
      void load(webgl);
    }
    refresh();
  }

  map.on("moveend", () => {
    const size = map.getSize();
    if (!size) return;
    const extent = map.getView().calculateExtent(size);
    for (const { item, display, request } of slots.values()) {
      if (display?.layer.getVisible() && display.window) {
        void display
          .window(extent, Math.max(1, Math.min(1536, Math.round(Math.max(...size)))))
          .then(() => {
            if (!request.signal.aborted) notify(item.id);
          })
          .catch((error) => {
            if (!request.signal.aborted && error?.name !== "AbortError") report(item.id, error);
          });
      }
    }
  });

  const resizeObserver = new ResizeObserver(() => {
    map.updateSize();
  });
  resizeObserver.observe(target);

  const unsub = useMapStore.subscribe(sync);
  sync();
  return () => {
    resizeObserver.disconnect();
    unsub();
    for (const slot of slots.values()) remove(slot);
    map.setTarget(undefined);
    map.dispose();
  };
}

export function MapPanel({ projectId }: { projectId: string }) {
  const target = useRef<HTMLDivElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const state = useMapStore();
  const assets = useAssetStore((s) => s.assets);
  const [frame, setFrame] = useState(world);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [layersOpen, setLayersOpen] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [uploading, setUploading] = useState(false);

  const mappableAssets = assets.filter(
    (a) => a.localPath && ["raster", "vector", "image"].includes(a.kind),
  );

  useEffect(() => {
    if (!projectId || !target.current || typeof ResizeObserver === "undefined") return;
    let active = true;
    setFrame(world);
    const stop = mountMap(target.current, projectId, setFrame, (id, error) => {
      if (active)
        setErrors((prev) => {
          if (prev[id] === error) return prev;
          const next = { ...prev };
          if (error) next[id] = error;
          else delete next[id];
          return next;
        });
    });
    return () => {
      active = false;
      stop();
    };
  }, [projectId]);

  const reorder = (id: string, delta: number) => {
    const ids = state.layers.map((item) => item.id);
    const index = ids.indexOf(id);
    if (index + delta < 0 || index + delta >= ids.length) return;
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    state.reorderLayers(ids);
  };

  const handleUploadLocal = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setAddOpen(false);
    try {
      for (const file of files) {
        try {
          const { path } = await restApi.uploadFile(projectId, file);
          useWorkspaceStore.getState().invalidate([path]);
          const outcome = openMapFile(path);
          if (outcome === "opened") {
            useUiRequestStore.getState().pushNotification(`已加载 ${file.name} 到地图`, "info");
          } else if (outcome === "needs_inspect") {
            useUiRequestStore.getState().receiveRequest({
              type: "extension_ui_request",
              id: `inspect-${Date.now()}`,
              method: "set_editor_text",
              text: `请勘查 ${JSON.stringify(path)} 并在地图中展示。`,
            });
            useUiRequestStore
              .getState()
              .pushNotification(`已上传 ${file.name}，已为你准备好勘查指令，发送后即可加载到地图`, "info");
          } else {
            useUiRequestStore.getState().pushNotification(`已上传 ${file.name}`, "info");
          }
        } catch (err) {
          useUiRequestStore
            .getState()
            .pushNotification(`${file.name}：${err instanceof Error ? err.message : "上传失败"}`, "error");
        }
      }
    } finally {
      setUploading(false);
    }
  };

  const basemapOptions: ReadonlyArray<{ id: BasemapKind; label: string; disabled?: boolean }> = [
    { id: "none", label: "无底图" },
    { id: "osm", label: "街道" },
    { id: "tianditu", label: "天地图", disabled: !import.meta.env.VITE_TIANDITU_TOKEN },
  ];

  return (
    <section aria-label="影像地图" className="rspi-map-canvas relative h-full w-full overflow-hidden bg-[#eef1f4]">
      {/* Full-bleed OpenLayers Canvas */}
      <div
        ref={target}
        tabIndex={0}
        aria-label="地图画布"
        className="h-full w-full focus:outline-none"
      />

      {/* Top Floating Frosted Controls */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex flex-wrap items-center justify-between gap-2">
        {/* Basemap Segmented Control */}
        <div
          role="group"
          aria-label="底图切换"
          className="glass-surface pointer-events-auto inline-flex items-center gap-0.5 rounded-xl border border-black/[0.08] p-1 shadow-float"
        >
          {basemapOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={frame !== world || opt.disabled}
              onClick={() => state.setBasemap(opt.id)}
              className={cn(
                "rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                state.basemap === opt.id
                  ? "bg-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          ))}
          {frame !== world && (
            <span className="px-2 text-[11px] font-medium text-primary">图像坐标</span>
          )}
        </div>

        {/* Right Quick Controls: Add Imagery & Layer Drawer Toggle */}
        <div className="pointer-events-auto flex items-center gap-1.5">
          <div className="relative">
            <button
              type="button"
              disabled={uploading}
              onClick={() => setAddOpen((v) => !v)}
              className={cn(
                "glass-surface inline-flex h-8 items-center gap-1.5 rounded-xl border border-black/[0.08] px-2.5 text-[12px] font-medium text-foreground shadow-float transition-colors hover:bg-surface cursor-pointer",
                addOpen && "bg-surface ring-2 ring-primary/20",
              )}
            >
              <Plus className="h-3.5 w-3.5 text-primary" />
              <span>{uploading ? "上传中…" : "添加影像"}</span>
            </button>

            {addOpen && (
              <div className="glass-surface animate-popover-in absolute right-0 top-full z-30 mt-2 w-64 overflow-hidden rounded-2xl border border-black/[0.09] p-2 shadow-popover">
                <button
                  type="button"
                  onClick={() => uploadInput.current?.click()}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-foreground transition-colors hover:bg-black/[0.05] cursor-pointer"
                >
                  <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent text-primary">
                    <Upload className="h-3.5 w-3.5" />
                  </div>
                  <div>
                    <div>上传本地影像或矢量</div>
                    <div className="text-[11px] font-normal text-subtle-foreground">
                      GeoTIFF / GeoJSON / PNG
                    </div>
                  </div>
                </button>

                {mappableAssets.length > 0 && (
                  <>
                    <div className="my-1.5 border-t border-border" />
                    <div className="px-2.5 py-1 text-[11px] font-medium text-subtle-foreground">
                      项目已有数据
                    </div>
                    <div className="max-h-44 space-y-0.5 overflow-y-auto">
                      {mappableAssets.map((asset) => {
                        const filename = asset.localPath?.split("/").at(-1) ?? asset.assetId;
                        const loaded = state.layers.some((l) => l.id === asset.assetId);
                        return (
                          <button
                            key={asset.assetId}
                            type="button"
                            onClick={() => {
                              openMapAsset(asset);
                              setLayersOpen(true);
                              setAddOpen(false);
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-foreground transition-colors hover:bg-black/[0.05] cursor-pointer"
                          >
                            <span className="min-w-0 flex-1 truncate">{filename}</span>
                            {loaded && (
                              <span className="shrink-0 text-[10.5px] text-primary">已加载</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            aria-expanded={layersOpen}
            aria-label="切换图层管理"
            onClick={() => setLayersOpen((open) => !open)}
            className={cn(
              "glass-surface inline-flex h-8 items-center gap-1.5 rounded-xl border border-black/[0.08] px-2.5 text-[12px] font-medium text-foreground shadow-float transition-colors hover:bg-surface cursor-pointer",
              layersOpen && state.layers.length > 0 && "bg-surface",
            )}
          >
            <Layers className="h-3.5 w-3.5 text-primary" />
            <span className="tabular-nums">图层 {state.layers.length}</span>
          </button>
        </div>
      </div>

      <input
        ref={uploadInput}
        type="file"
        multiple
        hidden
        aria-label="上传地图影像文件"
        onChange={(e) => {
          void handleUploadLocal(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />

      {/* Clean Centered Empty State */}
      {state.layers.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="glass-surface pointer-events-auto flex max-w-[260px] flex-col items-center gap-3 rounded-2xl border border-black/[0.08] px-5 py-5 text-center shadow-float">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-accent text-primary">
              <ImagePlus className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <div className="text-[13px] font-semibold text-foreground">地图画布已就绪</div>
              <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                从资产、文件或对话结果中选择影像，或直接导入本地数据查看。
              </p>
            </div>
            <Button size="xs" onClick={() => setAddOpen(true)}>
              <Plus className="h-3 w-3" />
              添加影像
            </Button>
          </div>
        </div>
      )}

      {/* Floating Frosted Layer Panel */}
      {layersOpen && state.layers.length > 0 && (
        <div className="glass-surface animate-popover-in absolute bottom-3.5 left-3 z-10 flex max-h-[52%] w-[min(300px,calc(100%-4.25rem))] flex-col overflow-hidden rounded-2xl border border-black/[0.08] shadow-popover">
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
              <Layers className="h-3.5 w-3.5 text-primary" />
              <span>已加载图层</span>
              <span className="tabular-nums text-subtle-foreground">({state.layers.length})</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => state.clearLayers()}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-red-500/10 hover:text-destructive cursor-pointer"
                title="清空所有已加载图层"
              >
                <Trash2 className="h-3 w-3" />
                清空
              </button>
              <button
                type="button"
                aria-label="收起图层列表"
                onClick={() => setLayersOpen(false)}
                className="flex h-6 w-6 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
            {[...state.layers].reverse().map((item, index) => (
              <div
                key={item.id}
                className="space-y-2 rounded-xl border border-border bg-surface/90 p-2.5 shadow-2xs"
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={"显示 " + item.name}
                    aria-pressed={item.visible}
                    onClick={() => state.toggleLayer(item.id)}
                    className={cn(
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition-colors cursor-pointer",
                      item.visible
                        ? "bg-accent text-primary"
                        : "bg-black/[0.045] text-subtle-foreground",
                    )}
                    title={item.visible ? "隐藏图层" : "显示图层"}
                  >
                    {item.visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  </button>

                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-foreground transition-colors hover:text-primary cursor-pointer"
                    title={"定位到 " + item.name}
                    onClick={() => state.focusLayer(item.id)}
                  >
                    {item.name}
                  </button>

                  <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">
                    {LAYER_KIND_LABEL[item.kind]}
                  </Badge>
                </div>

                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-[11px] text-subtle-foreground">透明度</span>
                  <Slider
                    aria-label={`${item.name} 透明度`}
                    className="flex-1"
                    min={0}
                    max={1}
                    step={0.05}
                    value={item.opacity}
                    onChange={(val) => state.setOpacity(item.id, val)}
                  />
                  <span className="w-8 text-right tabular-nums text-[11px] text-muted-foreground">
                    {Math.round(item.opacity * 100)}%
                  </span>
                </div>

                <div className="flex items-center justify-between border-t border-border/70 pt-1.5">
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-label={"定位 " + item.name}
                      title="缩放至该图层"
                      onClick={() => state.focusLayer(item.id)}
                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground cursor-pointer"
                    >
                      <MapPin className="h-3 w-3" />
                      定位
                    </button>
                    <button
                      type="button"
                      aria-label={"上移 " + item.name}
                      disabled={index === 0}
                      onClick={() => reorder(item.id, 1)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground disabled:opacity-30 cursor-pointer"
                      title="上移图层"
                    >
                      <ChevronUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={"下移 " + item.name}
                      disabled={index === state.layers.length - 1}
                      onClick={() => reorder(item.id, -1)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground disabled:opacity-30 cursor-pointer"
                      title="下移图层"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <button
                    type="button"
                    aria-label={"移除 " + item.name}
                    onClick={() => state.removeLayer(item.id)}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-red-500/10 hover:text-destructive cursor-pointer"
                    title="从地图移除该图层"
                  >
                    <Trash2 className="h-3 w-3" />
                    移除
                  </button>
                </div>

                {errors[item.id] && (
                  <p role="alert" className="rounded-lg bg-red-50 px-2 py-1 text-[11px] text-red-700">
                    {errors[item.id]}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

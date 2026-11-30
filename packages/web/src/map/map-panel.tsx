import "ol/ol.css";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import TileLayer from "ol/layer/Tile.js";
import OSM from "ol/source/OSM.js";
import XYZ from "ol/source/XYZ.js";
import { transformExtent } from "ol/proj.js";
import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  Plus,
  Trash2,
  Upload,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import { useLayoutStore } from "@/stores/layout-store";
import {
  openMapAsset,
  openMapFile,
  useMapStore,
  type BasemapKind,
  type MapLayerItem,
  type TiandituStyle,
} from "@/stores/map-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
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

function createTiandituSource(layer: "img_w" | "cia_w" | "vec_w" | "cva_w", token: string) {
  return new XYZ({
    url: `https://t{0-7}.tianditu.gov.cn/DataServer?T=${layer}&x={x}&y={y}&l={z}&tk=${encodeURIComponent(token)}`,
    attributions: "天地图",
    maxZoom: 18,
    crossOrigin: "anonymous",
  });
}

function createEsriSource(service: "World_Imagery" | "Reference/World_Boundaries_and_Places") {
  return new XYZ({
    url: `https://server.arcgisonline.com/ArcGIS/rest/services/${service}/MapServer/tile/{z}/{y}/{x}`,
    attributions: service === "World_Imagery" ? "Esri, Maxar, Earthstar Geographics" : undefined,
    maxZoom: 19,
    crossOrigin: "anonymous",
  });
}

function mountMap(
  target: HTMLElement,
  project: string,
  onFrame: (frame: string) => void,
  notify: (id: string, error?: string) => void,
) {
  const gl = document.createElement("canvas").getContext("webgl2");
  const webgl = !!gl;
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  const base = new TileLayer({ zIndex: -2 });
  const baseLabel = new TileLayer({ zIndex: -1 });
  const map = new OlMap({ target, layers: [base, baseLabel], view: new View({ center: [0, 0], zoom: 1 }) });
  const slots = new Map<string, Slot>();
  let frame = world;
  let focused: Slot | undefined;
  let revision = -1;
  let focusBounds: number[] | null = null;
  let basemapKey: string | undefined;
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
    baseLabel.setVisible(frame === world);
    const nextBasemapKey = `${state.basemap}:${state.onlineStyle}:${state.tiandituStyle}:${state.tiandituToken ?? ""}`;
    if (nextBasemapKey !== basemapKey) {
      basemapKey = nextBasemapKey;
      if (state.basemap === "osm") {
        if (state.onlineStyle === "img") {
          base.setSource(createEsriSource("World_Imagery"));
          baseLabel.setSource(createEsriSource("Reference/World_Boundaries_and_Places"));
        } else {
          base.setSource(new OSM());
          baseLabel.setSource(null);
        }
      } else if (state.basemap === "tianditu" && state.tiandituToken) {
        const baseLayer = state.tiandituStyle === "vec" ? "vec_w" : "img_w";
        const labelLayer = state.tiandituStyle === "vec" ? "cva_w" : "cia_w";
        base.setSource(createTiandituSource(baseLayer, state.tiandituToken));
        baseLabel.setSource(createTiandituSource(labelLayer, state.tiandituToken));
      } else {
        base.setSource(null);
        baseLabel.setSource(null);
      }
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
  const mapSettingsVersion = useWorkspaceVersion("settings/map");
  const [frame, setFrame] = useState(world);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [layersOpen, setLayersOpen] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    let active = true;
    void restApi
      .getMapSettings()
      .then((settings) => {
        if (active) useMapStore.getState().applyMapSettings(settings);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mapSettingsVersion]);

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

  const basemapOptions: ReadonlyArray<{ id: BasemapKind; label: string }> = [
    { id: "none", label: "无底图" },
    { id: "osm", label: "在线地图" },
    { id: "tianditu", label: "天地图" },
  ];

  const mapStyleOptions: ReadonlyArray<{ id: TiandituStyle; label: string }> = [
    { id: "img", label: "影像" },
    { id: "vec", label: "矢量" },
  ];

  const showStyleToggle =
    state.basemap === "osm" || (state.basemap === "tianditu" && Boolean(state.tiandituToken));
  const activeMapStyle = state.basemap === "osm" ? state.onlineStyle : state.tiandituStyle;

  return (
    <section
      aria-label="影像地图"
      className="rspi-map-canvas group/map relative h-full w-full overflow-hidden bg-surface-solid"
    >
      <div
        ref={target}
        tabIndex={0}
        aria-label="地图画布"
        className="h-full w-full focus:outline-none"
      />

      <div className="pointer-events-none absolute left-4 right-4 top-4 z-20 flex flex-wrap items-start gap-2">
        <div
          role="group"
          aria-label="底图切换"
          data-glass=""
          className="glass-strong pointer-events-auto inline-flex items-center gap-1 rounded-xl p-1"
        >
          {basemapOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={frame !== world}
              title={opt.id === "tianditu" && !state.tiandituToken ? "点击配置天地图 API Key" : undefined}
              onClick={() => {
                if (opt.id === "tianditu" && !state.tiandituToken) {
                  useLayoutStore.getState().openSettings("map");
                  return;
                }
                state.setBasemap(opt.id);
              }}
              className={cn(
                "h-8 rounded-lg px-3 text-sm font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                state.basemap === opt.id
                  ? "bg-fill text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {showStyleToggle && (
          <div
            role="group"
            aria-label={state.basemap === "osm" ? "在线地图样式" : "天地图样式"}
            data-glass=""
            className="glass-strong pointer-events-auto inline-flex items-center gap-1 rounded-xl p-1"
          >
            {mapStyleOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={frame !== world}
                aria-pressed={activeMapStyle === opt.id}
                onClick={() =>
                  state.basemap === "osm"
                    ? state.setOnlineStyle(opt.id)
                    : state.setTiandituStyle(opt.id)
                }
                className={cn(
                  "h-8 rounded-lg px-3 text-sm font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                  activeMapStyle === opt.id
                    ? "bg-fill text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}

        <div className="pointer-events-auto ml-auto flex items-center gap-2">
          <Button
            className="shadow-overlay"
            disabled={uploading}
            aria-expanded={addOpen}
            onClick={() => setAddOpen((v) => !v)}
          >
            {uploading ? <Loader2 className="animate-spin" /> : <Plus />}
            {uploading ? "上传中…" : "添加影像"}
          </Button>

          {addOpen && (
            <div
              role="menu"
              data-glass=""
              className="glass-strong animate-popover-in absolute right-0 top-full z-30 mt-2 w-72 max-w-full rounded-2xl p-2"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => uploadInput.current?.click()}
                className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer"
              >
                <Upload className="text-muted-foreground" />
                上传本地数据
              </button>

              {mappableAssets.length > 0 && (
                <div className="mt-2 max-h-48 overflow-y-auto">
                  {mappableAssets.map((asset) => {
                    const filename = asset.localPath?.split("/").at(-1) ?? asset.assetId;
                    const loaded = state.layers.some((l) => l.id === asset.assetId);
                    return (
                      <button
                        key={asset.assetId}
                        type="button"
                        role="menuitem"
                        title={asset.localPath}
                        onClick={() => {
                          openMapAsset(asset);
                          setLayersOpen(true);
                          setAddOpen(false);
                        }}
                        className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill focus-visible:bg-fill focus-visible:outline-none cursor-pointer"
                      >
                        <span className="min-w-0 flex-1 truncate">{filename}</span>
                        {loaded && <Check className="text-muted-foreground" aria-label="已加载" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <Button
            variant="secondary"
            aria-expanded={layersOpen}
            aria-label="切换图层管理"
            onClick={() => setLayersOpen((open) => !open)}
            className="glass-strong hover:bg-fill"
          >
            <Layers className="text-muted-foreground" />
            <span className="tabular-nums">图层 {state.layers.length}</span>
          </Button>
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

      {state.layers.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <Button className="pointer-events-auto shadow-overlay" onClick={() => setAddOpen(true)}>
            <Plus />
            添加影像
          </Button>
        </div>
      )}

      {frame !== world && (
        <div className="glass-strong pointer-events-none absolute bottom-4 right-20 z-10 rounded-lg px-2 text-sm text-muted-foreground opacity-0 transition-opacity group-hover/map:opacity-100">
          图像坐标
        </div>
      )}

      {layersOpen && state.layers.length > 0 && (
        <div
          data-glass=""
          className="glass-strong animate-popover-in absolute bottom-4 left-4 z-10 flex max-h-[52%] w-72 max-w-[calc(100%-96px)] flex-col rounded-2xl p-2"
        >
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 pl-3">
            <span className="text-sm font-semibold text-foreground">图层</span>
            <Button variant="ghost" size="xs" onClick={() => state.clearLayers()}>
              清空
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {[...state.layers].reverse().map((item, index) => (
              <div key={item.id} className="group rounded-xl pb-2">
                <div className="flex h-10 items-center gap-2 pr-2">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"显示 " + item.name}
                    aria-pressed={item.visible}
                    title={item.visible ? "隐藏图层" : "显示图层"}
                    onClick={() => state.toggleLayer(item.id)}
                    className={item.visible ? "text-foreground" : "text-muted-foreground"}
                  >
                    {item.visible ? <Eye /> : <EyeOff />}
                  </Button>
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground transition-colors hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:text-primary"
                    title={"定位到 " + item.name}
                    onClick={() => state.focusLayer(item.id)}
                  >
                    {item.name}
                  </button>
                  <span className="shrink-0 text-sm text-muted-foreground">
                    {LAYER_KIND_LABEL[item.kind]}
                  </span>
                </div>

                <div className="flex max-h-0 items-center gap-1 overflow-hidden pl-10 opacity-0 transition-[max-height,opacity] duration-150 group-hover:max-h-10 group-hover:opacity-100 group-focus-within:max-h-10 group-focus-within:opacity-100">
                  <Slider
                    aria-label={`${item.name} 透明度`}
                    className="mr-2 min-w-0 flex-1"
                    min={0}
                    max={1}
                    step={0.05}
                    value={item.opacity}
                    onChange={(val) => state.setOpacity(item.id, val)}
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"上移 " + item.name}
                    title="上移"
                    disabled={index === 0}
                    onClick={() => reorder(item.id, 1)}
                  >
                    <ChevronUp />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"下移 " + item.name}
                    title="下移"
                    disabled={index === state.layers.length - 1}
                    onClick={() => reorder(item.id, -1)}
                  >
                    <ChevronDown />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={"移除 " + item.name}
                    title="移除"
                    onClick={() => state.removeLayer(item.id)}
                  >
                    <Trash2 />
                  </Button>
                </div>

                {errors[item.id] && (
                  <p role="alert" className="flex items-start gap-2 pl-10 pr-2 text-sm text-muted-foreground">
                    <AlertCircle className="text-destructive" />
                    <span className="min-w-0 flex-1">{errors[item.id]}</span>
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

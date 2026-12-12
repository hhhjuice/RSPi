import "ol/ol.css";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import TileLayer from "ol/layer/Tile.js";
import { transformExtent } from "ol/proj.js";
import OSM from "ol/source/OSM.js";
import XYZ from "ol/source/XYZ.js";
import { useEffect, useRef, useState } from "react";
import { AlertCircle, ChevronDown, ChevronUp, Eye, EyeOff, Layers, Loader2, Plus, Trash2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { SlidingIndicator } from "@/components/ui/sliding-indicator";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { useLayoutStore } from "@/stores/layout-store";
import { openMapFile, useMapStore, type BasemapKind, type MapLayerItem, type TiandituStyle } from "@/stores/map-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore, useWorkspaceVersion } from "@/stores/workspace-store";
import { loadLayer, olProjectionFor, world, type DisplayLayer } from "./sources";

interface Slot { item: MapLayerItem; request: AbortController; display?: DisplayLayer; }
const KIND_LABEL: Record<MapLayerItem["kind"], string> = { raster: "栅格", vector: "矢量", view: "视图" };
const BASEMAP_OPTS: ReadonlyArray<{ id: BasemapKind; label: string }> = [{ id: "none", label: "无底图" }, { id: "osm", label: "在线地图" }, { id: "tianditu", label: "天地图" }];
const STYLE_OPTS: ReadonlyArray<{ id: TiandituStyle; label: string }> = [{ id: "img", label: "影像" }, { id: "vec", label: "矢量" }];

const xyz = (url: string, maxZoom: number, attributions?: string) => new XYZ({ url, attributions, maxZoom, crossOrigin: "anonymous" });
const tdt = (l: "img_w" | "cia_w" | "vec_w" | "cva_w", tk: string) => xyz(`https://t{0-7}.tianditu.gov.cn/DataServer?T=${l}&x={x}&y={y}&l={z}&tk=${encodeURIComponent(tk)}`, 18, "天地图");
const esri = (s: "World_Imagery" | "Reference/World_Boundaries_and_Places") => xyz(`https://server.arcgisonline.com/ArcGIS/rest/services/${s}/MapServer/tile/{z}/{y}/{x}`, 19, s === "World_Imagery" ? "Esri, Maxar, Earthstar Geographics" : undefined);

function mountMap(target: HTMLElement, project: string, onFrame: (f: string) => void, notify: (id: string, err?: string) => void) {
  const base = new TileLayer({ zIndex: -2 }), baseLabel = new TileLayer({ zIndex: -1 });
  const map = new OlMap({ target, layers: [base, baseLabel], view: new View({ center: [0, 0], zoom: 1 }) });
  const slots = new Map<string, Slot>();
  let frame = world, focused: Slot | undefined, rev = -1, focusBounds: number[] | null = null, bmKey: string | undefined;
  let moveTimer: ReturnType<typeof setTimeout> | null = null;
  const report = (id: string, e: unknown) => notify(id, e instanceof Error ? e.message : String(e));

  function refresh() {
    const s = useMapStore.getState();
    const req = slots.get(s.focusedLayerId ?? ""), sel = req?.display ? req : [...slots.values()].reverse().find((x) => x.display);
    if (!sel && !s.layers.length) {
      focused = undefined; focusBounds = null;
      if (frame !== world) { frame = world; onFrame(world); map.setView(new View({ projection: world, center: [0, 0], zoom: 1 })); }
    } else if (sel?.display && (sel !== focused || rev !== s.focusRevision)) {
      rev = s.focusRevision; focused = sel;
      const d = sel.display;
      if (frame !== d.frame) {
        frame = d.frame; onFrame(frame);
        map.setView(new View({ projection: olProjectionFor(frame), center: [0, 0], zoom: 1, maxZoom: 30, maxResolution: frame === world ? undefined : Math.max(1, (d.extent[2] - d.extent[0]) / 64, (d.extent[3] - d.extent[1]) / 64) }));
      }
      map.getView().fit(d.extent, { size: map.getSize(), padding: [36, 36, 36, 36], maxZoom: 20 });
    }
    for (const item of s.layers) {
      const d = slots.get(item.id)?.display;
      if (d) { d.layer.setVisible(item.visible && d.frame === frame); d.layer.setOpacity(item.opacity); d.layer.setZIndex(item.order + 1); }
    }
    base.setVisible(frame === world); baseLabel.setVisible(frame === world);
    const nextKey = `${s.basemap}:${s.onlineStyle}:${s.tiandituStyle}:${s.tiandituToken ?? ""}`;
    if (nextKey !== bmKey) {
      bmKey = nextKey;
      if (s.basemap === "osm") {
        base.setSource(s.onlineStyle === "img" ? esri("World_Imagery") : new OSM());
        baseLabel.setSource(s.onlineStyle === "img" ? esri("Reference/World_Boundaries_and_Places") : null);
      } else if (s.basemap === "tianditu" && s.tiandituToken) {
        base.setSource(tdt(s.tiandituStyle === "vec" ? "vec_w" : "img_w", s.tiandituToken));
        baseLabel.setSource(tdt(s.tiandituStyle === "vec" ? "cva_w" : "cia_w", s.tiandituToken));
      } else { base.setSource(null); baseLabel.setSource(null); }
    }
    if (frame === world && s.focusBboxWgs84 && s.focusBboxWgs84 !== focusBounds) {
      focusBounds = s.focusBboxWgs84;
      map.getView().fit(transformExtent(focusBounds, "EPSG:4326", world), { padding: [24, 24, 24, 24], maxZoom: 20 });
    }
  }

  function remove(slot: Slot) {
    slot.request.abort();
    if (slot.display) { map.removeLayer(slot.display.layer); slot.display.dispose(); }
    if (focused === slot) focused = undefined;
    slots.delete(slot.item.id); notify(slot.item.id);
  }

  function sync() {
    const items = useMapStore.getState().layers;
    for (const slot of slots.values()) {
      const next = items.find((x) => x.id === slot.item.id);
      if (!next || next.kind !== slot.item.kind || next.filePath !== slot.item.filePath || next.viewMetadata !== slot.item.viewMetadata) remove(slot);
    }
    for (const item of items) {
      if (slots.has(item.id)) continue;
      const slot: Slot = { item, request: new AbortController() };
      slots.set(item.id, slot);
      void loadLayer(project, item, slot.request.signal).then((d) => {
        if (slot.request.signal.aborted) { d.dispose(); return; }
        slot.display = d; map.addLayer(d.layer); refresh();
      }).catch((e) => { if (!slot.request.signal.aborted) report(item.id, e); });
    }
    refresh();
  }

  map.on("moveend", () => {
    if (moveTimer !== null) clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      moveTimer = null;
      const size = map.getSize();
      if (!size) return;
      const extent = map.getView().calculateExtent(size), px = Math.max(1, Math.min(1536, Math.round(Math.max(...size))));
      for (const { item, display, request } of slots.values()) {
        if (display?.layer.getVisible() && display.window) {
          void display.window(extent, px).then(() => !request.signal.aborted && notify(item.id)).catch((e) => !request.signal.aborted && e?.name !== "AbortError" && report(item.id, e));
        }
      }
    }, 120);
  });

  const ro = new ResizeObserver(() => map.updateSize());
  ro.observe(target);
  const unsub = useMapStore.subscribe(sync);
  sync();
  return () => { if (moveTimer !== null) clearTimeout(moveTimer); ro.disconnect(); unsub(); for (const s of slots.values()) remove(s); map.setTarget(undefined); map.dispose(); };
}

function PillGroup<T extends string>({ label, options, value, disabled, titleOf, onSelect }: {
  label: string; options: ReadonlyArray<{ id: T; label: string }>; value: T; disabled?: boolean; titleOf?: (id: T) => string | undefined; onSelect: (id: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="glass-strong segments pointer-events-auto inline-flex items-center">
      <SlidingIndicator selector='[aria-pressed="true"]' />
      {options.map((o) => (
        <button key={o.id} type="button" disabled={disabled} aria-pressed={value === o.id} title={titleOf?.(o.id)} onClick={() => onSelect(o.id)}
          className={cn("h-8 rounded-full px-3 text-sm font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40", value === o.id ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function MapPanel({ projectId }: { projectId: string }) {
  const target = useRef<HTMLDivElement>(null), uploadInput = useRef<HTMLInputElement>(null), mountedRef = useRef(true);
  const layers = useMapStore((s) => s.layers), basemap = useMapStore((s) => s.basemap);
  const onlineStyle = useMapStore((s) => s.onlineStyle), tiandituToken = useMapStore((s) => s.tiandituToken), tiandituStyle = useMapStore((s) => s.tiandituStyle);
  const mapSettingsVersion = useWorkspaceVersion("settings/map");
  const [frame, setFrame] = useState(world), [errors, setErrors] = useState<Record<string, string>>({});
  const [layersOpen, setLayersOpen] = useState(true), [uploading, setUploading] = useState(false);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    void restApi.getMapSettings().then((s) => active && useMapStore.getState().applyMapSettings(s)).catch(() => {});
    return () => { active = false; };
  }, [mapSettingsVersion]);
  useEffect(() => {
    if (!projectId || !target.current || typeof ResizeObserver === "undefined") return;
    let active = true; setFrame(world);
    const stop = mountMap(target.current, projectId, setFrame, (id, err) => active && setErrors((p) => {
      if (p[id] === err) return p;
      const n = { ...p }; if (err) n[id] = err; else delete n[id]; return n;
    }));
    return () => { active = false; stop(); };
  }, [projectId]);

  const reorder = (id: string, delta: number) => {
    const ids = layers.map((x) => x.id), i = ids.indexOf(id);
    if (i + delta < 0 || i + delta >= ids.length) return;
    [ids[i], ids[i + delta]] = [ids[i + delta], ids[i]];
    useMapStore.getState().reorderLayers(ids);
  };

  const handleUpload = async (files: File[]) => {
    if (!files.length) return;
    setUploading(true);
    try {
      for (const file of files) {
        if (!mountedRef.current || useSessionStore.getState().activeProjectId !== projectId) return;
        try {
          const { path } = await restApi.uploadFile(projectId, file, { autoRename: true });
          if (!mountedRef.current || useSessionStore.getState().activeProjectId !== projectId) return;
          const name = path.split("/").at(-1) || file.name;
          useWorkspaceStore.getState().invalidate([path]);
          const opened = openMapFile(path) === "opened";
          if (opened) setLayersOpen(true);
          useUiRequestStore.getState().pushNotification(opened ? `已加载 ${name} 到地图` : `已上传 ${name}，暂不支持直接在地图中预览该格式，可交由助手处理`, "info");
        } catch (err) {
          if (!mountedRef.current || useSessionStore.getState().activeProjectId !== projectId) return;
          useUiRequestStore.getState().pushNotification(`${file.name}：${err instanceof Error ? err.message : "上传失败"}`, "error");
        }
      }
    } finally { if (mountedRef.current) setUploading(false); }
  };

  const uploadBtn = (cls?: string) => (
    <Button className={cn("shadow-overlay", cls)} disabled={uploading} onClick={() => uploadInput.current?.click()}>
      {uploading ? <Loader2 className="animate-spin" /> : <Plus />}{uploading ? "上传中…" : "添加影像"}
    </Button>
  );
  const showStyle = basemap === "osm" || (basemap === "tianditu" && Boolean(tiandituToken));

  return (
    <section aria-label="影像地图" className="rspi-map-canvas group/map relative h-full w-full overflow-hidden bg-surface-solid">
      <div ref={target} tabIndex={0} aria-label="地图画布" className="h-full w-full focus:outline-none" />
      <div className="pointer-events-none absolute left-4 right-4 top-4 z-20 flex flex-wrap items-start gap-2">
        <PillGroup label="底图切换" options={BASEMAP_OPTS} value={basemap} disabled={frame !== world}
          titleOf={(id) => (id === "tianditu" && !tiandituToken ? "点击配置天地图 API Key" : undefined)}
          onSelect={(id) => (id === "tianditu" && !tiandituToken ? useLayoutStore.getState().openSettings("map") : useMapStore.getState().setBasemap(id))} />
        {showStyle && (
          <PillGroup label={basemap === "osm" ? "在线地图样式" : "天地图样式"} options={STYLE_OPTS}
            value={basemap === "osm" ? onlineStyle : tiandituStyle} disabled={frame !== world}
            onSelect={(id) => (basemap === "osm" ? useMapStore.getState().setOnlineStyle(id) : useMapStore.getState().setTiandituStyle(id))} />
        )}
        <div className="pointer-events-auto ml-auto flex items-center gap-2">
          {layers.length > 0 && uploadBtn()}
          <Button variant="secondary" aria-expanded={layersOpen} aria-label="切换图层管理" onClick={() => setLayersOpen((o) => !o)} className="glass-strong hover:bg-fill">
            <Layers className="text-muted-foreground" /><span className="tabular-nums">图层 {layers.length}</span>
          </Button>
        </div>
      </div>

      <input ref={uploadInput} type="file" multiple hidden aria-label="上传地图影像文件" onChange={(e) => { void handleUpload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
      {layers.length === 0 && <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">{uploadBtn("pointer-events-auto")}</div>}
      {frame !== world && <div className="glass-strong pointer-events-none absolute bottom-4 right-20 z-10 rounded-lg px-2 text-sm text-muted-foreground opacity-0 transition-opacity group-hover/map:opacity-100">图像坐标</div>}

      {layersOpen && layers.length > 0 && (
        <div className="glass-strong animate-popover-in absolute bottom-4 left-4 z-10 flex max-h-[52%] w-72 max-w-[calc(100%-96px)] flex-col rounded-2xl p-2">
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 pl-3">
            <span className="text-sm font-semibold text-foreground">图层</span>
            <Button variant="ghost" size="xs" onClick={() => useMapStore.getState().clearLayers()}>清空</Button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {[...layers].reverse().map((item, idx) => (
              <div key={item.id} className="group rounded-xl pb-2">
                <div className="flex h-10 items-center gap-2 pr-2">
                  <Button variant="ghost" size="icon-sm" aria-label={`显示 ${item.name}`} aria-pressed={item.visible} title={item.visible ? "隐藏图层" : "显示图层"}
                    onClick={() => useMapStore.getState().toggleLayer(item.id)} className={item.visible ? "text-foreground" : "text-muted-foreground"}>
                    {item.visible ? <Eye /> : <EyeOff />}
                  </Button>
                  <button type="button" title={`定位到 ${item.name}`} onClick={() => useMapStore.getState().focusLayer(item.id)}
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground transition-colors hover:text-primary cursor-pointer focus-visible:outline-none focus-visible:text-primary">
                    {item.name}
                  </button>
                  <span className="shrink-0 text-sm text-muted-foreground">{KIND_LABEL[item.kind]}</span>
                </div>
                <div className="flex max-h-0 items-center gap-1 overflow-hidden pl-10 opacity-0 transition-[max-height,opacity] duration-150 group-hover:max-h-10 group-hover:opacity-100 group-focus-within:max-h-10 group-focus-within:opacity-100">
                  <Slider aria-label={`${item.name} 透明度`} className="mr-2 min-w-0 flex-1" min={0} max={1} step={0.05} value={item.opacity} onChange={(v) => useMapStore.getState().setOpacity(item.id, v)} />
                  <Button variant="ghost" size="icon-sm" aria-label={`上移 ${item.name}`} title="上移" disabled={idx === 0} onClick={() => reorder(item.id, 1)}><ChevronUp /></Button>
                  <Button variant="ghost" size="icon-sm" aria-label={`下移 ${item.name}`} title="下移" disabled={idx === layers.length - 1} onClick={() => reorder(item.id, -1)}><ChevronDown /></Button>
                  <Button variant="ghost" size="icon-sm" aria-label={`移除 ${item.name}`} title="移除" onClick={() => useMapStore.getState().removeLayer(item.id)}><Trash2 /></Button>
                </div>
                {errors[item.id] && <p role="alert" className="flex items-start gap-2 pl-10 pr-2 text-sm text-muted-foreground"><AlertCircle className="text-destructive" /><span className="min-w-0 flex-1">{errors[item.id]}</span></p>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

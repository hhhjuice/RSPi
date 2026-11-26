import "ol/ol.css";
import OlMap from "ol/Map.js";
import View from "ol/View.js";
import TileLayer from "ol/layer/Tile.js";
import OSM from "ol/source/OSM.js";
import XYZ from "ol/source/XYZ.js";
import { transformExtent } from "ol/proj.js";
import { useEffect, useRef, useState } from "react";
import { useMapStore, type MapLayerItem } from "../stores/map-store";
import { loadLayer, world, type DisplayLayer } from "./sources";

interface Slot {
  item: MapLayerItem;
  request: AbortController;
  display?: DisplayLayer;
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
    if (selected?.display && (selected !== focused || revision !== state.focusRevision)) {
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
      map.getView().fit(display.extent, { size: map.getSize(), padding: [24, 24, 24, 24], maxZoom: 20 });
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
        .fit(transformExtent(focusBounds, "EPSG:4326", world), { padding: [16, 16, 16, 16], maxZoom: 20 });
    }
  }

  function remove(slot: Slot) {
    slot.request.abort();
    if (slot.display) {
      map.removeLayer(slot.display.layer);
      slot.display.dispose();
    }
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
          // Range reads can also fail after the TIFF header and tile grid were read.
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
  const unsub = useMapStore.subscribe(sync);
  sync();
  return () => {
    unsub();
    for (const slot of slots.values()) remove(slot);
    map.setTarget(undefined);
    map.dispose();
  };
}

export function MapPanel({ projectId }: { projectId: string }) {
  const target = useRef<HTMLDivElement>(null);
  const state = useMapStore();
  const [frame, setFrame] = useState(world);
  const [errors, setErrors] = useState<Record<string, string>>({});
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
  return (
    <section aria-label="影像地图" className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <label>
          底图{" "}
          <select
            className="rounded border border-border bg-surface px-1 py-1"
            disabled={frame !== world}
            value={state.basemap}
            onChange={(e) => state.setBasemap(e.target.value as typeof state.basemap)}
          >
            <option value="none">无</option>
            <option value="osm">OpenStreetMap</option>
            <option value="tianditu" disabled={!import.meta.env.VITE_TIANDITU_TOKEN}>
              天地图
            </option>
          </select>
        </label>
        <span>
          {frame === world ? "" : "像素坐标 · "}图层 {state.layers.length}
        </span>
      </div>
      <div className="relative overflow-hidden rounded border border-border bg-surface-subtle">
        <div
          ref={target}
          tabIndex={0}
          aria-label="地图画布"
          style={{ height: "clamp(240px, 48vh, 620px)" }}
        />
        {!state.layers.length && (
          <p className="pointer-events-none absolute inset-x-3 top-1/2 text-center text-muted-foreground">
            在资产或影像视图中选择“在地图中打开”
          </p>
        )}
      </div>
      {[...state.layers].reverse().map((item, index) => (
        <div key={item.id} className="space-y-1 border-b border-border pb-2">
          <div className="flex items-center gap-2">
            <input
              aria-label={"显示 " + item.name}
              type="checkbox"
              checked={item.visible}
              onChange={() => state.toggleLayer(item.id)}
            />
            <button
              className="min-w-0 flex-1 truncate text-left"
              title={"定位 " + item.name}
              onClick={() => state.focusLayer(item.id)}
            >
              {item.name}
            </button>
            <button
              aria-label={"上移 " + item.name}
              disabled={index === 0}
              onClick={() => reorder(item.id, 1)}
            >
              ↑
            </button>
            <button
              aria-label={"下移 " + item.name}
              disabled={index === state.layers.length - 1}
              onClick={() => reorder(item.id, -1)}
            >
              ↓
            </button>
            <button aria-label={"移除 " + item.name} onClick={() => state.removeLayer(item.id)}>
              ×
            </button>
          </div>
          <label className="flex items-center gap-2 text-muted-foreground">
            透明度
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={item.opacity}
              onChange={(e) => state.setOpacity(item.id, Number(e.target.value))}
            />
          </label>
          {errors[item.id] && <p role="alert">{errors[item.id]}</p>}
        </div>
      ))}
    </section>
  );
}

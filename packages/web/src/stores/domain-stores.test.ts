import type { Plan, SessionEntry } from "@rspi/protocol";
import { beforeEach, describe, expect, test } from "vitest";
import { openMapFile, useMapStore } from "./map-store.js";
import { usePlanStore } from "./plan-store.js";

const entry = (id: string, customType: string, data: unknown) =>
  ({ type: "custom", customType, id, parentId: null, timestamp: "2026-11-26T12:00:00Z", data }) as SessionEntry;

describe("domain stores (plan, map)", () => {
  beforeEach(() => { usePlanStore.getState().reset(); useMapStore.getState().reset(); });

  test("planStore 从 REST 初始化并响应 rspi-plan / rspi-task / rspi-report 条目", () => {
    const store = usePlanStore.getState();
    store.hydrateTasks([{ taskId: "t1", goal: "洪水评估", status: "draft" }]);
    expect(usePlanStore.getState()).toMatchObject({ activeTaskId: "t1" });
    const plan: Plan = { taskId: "t1", goal: "洪水评估", status: "approved", inputs: ["a1"], steps: [{ id: "s1", title: "遥感分割", executor: "rs-analyst", dependsOn: [], status: "running" }], revisions: [] };
    store.applyEntry(entry("e1", "rspi-plan", plan));
    store.applyEntry(entry("e2", "rspi-task", { taskId: "t1", status: "done" }));
    store.applyEntry(entry("e3", "rspi-report", { taskId: "t1", path: "outputs/t1/report.md", summary: "淹没面积 12.4 km²" }));
    const s = usePlanStore.getState();
    expect(s.plansByTaskId.t1.steps).toHaveLength(1);
    expect(s.tasks.find((t) => t.taskId === "t1")?.status).toBe("done");
    expect(s.reportsByTaskId.t1).toEqual({ path: "outputs/t1/report.md", summary: "淹没面积 12.4 km²" });
  });

  test("openMapFile 按扩展名直开 GeoTIFF/矢量/静态图，其余返回 unsupported", () => {
    for (const ok of ["inputs/scene.tif", "inputs/scene2.TIFF", "inputs/roi.geojson", "outputs/preview.png"]) expect(openMapFile(ok)).toBe("opened");
    for (const no of ["inputs/raw.img", "inputs/raw.jp2", "inputs/cube.nc", "inputs/data.hdf5", "notes.txt"]) expect(openMapFile(no)).toBe("unsupported");
    expect(useMapStore.getState().layers.map((l) => [l.id, l.kind, l.filePath])).toEqual([
      ["file:inputs/scene.tif", "raster", "inputs/scene.tif"],
      ["file:inputs/scene2.TIFF", "raster", "inputs/scene2.TIFF"],
      ["file:inputs/roi.geojson", "vector", "inputs/roi.geojson"],
      ["file:outputs/preview.png", "view", "outputs/preview.png"],
    ]);
    useMapStore.getState().removeLayersByPath("inputs/scene.tif");
    expect(useMapStore.getState().layers.map((l) => l.filePath)).toEqual(["inputs/scene2.TIFF", "inputs/roi.geojson", "outputs/preview.png"]);
  });

  test("mapStore 默认无底图，支持图层管理、视角定位与天地图设置同步", () => {
    const store = useMapStore.getState();
    store.resetSettings();
    expect([store.basemap, store.onlineStyle, store.tiandituStyle]).toEqual(["none", "img", "img"]);
    store.setOnlineStyle("vec");
    expect(useMapStore.getState().onlineStyle).toBe("vec");

    store.upsertLayer({ id: "l1", filePath: "inputs/scene.tif", name: "scene.tif", kind: "raster", visible: true, opacity: 1, order: 0 });
    store.upsertLayer({ id: "l2", filePath: "inputs/flood.geojson", name: "flood.geojson", kind: "vector", visible: true, opacity: 0.8, order: 1 });
    store.toggleLayer("l1");
    store.setOpacity("l2", 0.5);
    store.reorderLayers(["l2", "l1"]);
    store.focusBbox([116.1, 39.8, 116.5, 40.1]);
    store.setBasemap("osm");

    const s = useMapStore.getState();
    expect(s.basemap).toBe("osm");
    expect(s.focusBboxWgs84).toEqual([116.1, 39.8, 116.5, 40.1]);
    expect(s.layers.map((l) => [l.id, l.visible, l.opacity, l.order])).toEqual([["l2", true, 0.5, 0], ["l1", false, 1, 1]]);

    s.applyMapSettings({ tiandituToken: "tdt-key-1", tiandituTokenSource: "config", tiandituStyle: "vec" });
    useMapStore.getState().setBasemap("tianditu");
    useMapStore.getState().setTiandituStyle("img");
    expect(useMapStore.getState()).toMatchObject({ tiandituToken: "tdt-key-1", tiandituStyle: "img" });

    useMapStore.getState().reset();
    expect(useMapStore.getState()).toMatchObject({ basemap: "none", tiandituToken: "tdt-key-1", tiandituStyle: "vec" });

    useMapStore.getState().setBasemap("tianditu");
    useMapStore.getState().applyMapSettings({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "vec" });
    expect(useMapStore.getState()).toMatchObject({ tiandituToken: null, basemap: "none" });
  });
});

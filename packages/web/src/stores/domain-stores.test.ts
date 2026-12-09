import type { Plan, SessionEntry } from "@rspi/protocol";
import { beforeEach, describe, expect, test } from "vitest";
import { openMapFile, useMapStore } from "./map-store.js";
import { usePlanStore } from "./plan-store.js";

describe("domain stores (plan, map)", () => {
  beforeEach(() => {
    usePlanStore.getState().reset();
    useMapStore.getState().reset();
  });

  test("planStore 从 REST 初始化并响应 rspi-plan / rspi-task / rspi-report 条目", () => {
    const store = usePlanStore.getState();
    store.hydrateTasks([{ taskId: "t1", goal: "洪水评估", status: "draft" }]);
    expect(usePlanStore.getState().tasks).toHaveLength(1);
    expect(usePlanStore.getState().activeTaskId).toBe("t1");

    const plan: Plan = {
      taskId: "t1",
      goal: "洪水评估",
      status: "approved",
      inputs: ["a1"],
      steps: [
        { id: "s1", title: "遥感分割", executor: "rs-analyst", dependsOn: [], status: "running" },
      ],
      revisions: [],
    };
    store.applyEntry({
      type: "custom",
      customType: "rspi-plan",
      id: "e1",
      parentId: null,
      timestamp: "2026-11-26T12:00:00Z",
      data: plan,
    } as SessionEntry);
    store.applyEntry({
      type: "custom",
      customType: "rspi-task",
      id: "e2",
      parentId: "e1",
      timestamp: "2026-11-26T12:01:00Z",
      data: { taskId: "t1", status: "done" },
    } as SessionEntry);
    store.applyEntry({
      type: "custom",
      customType: "rspi-report",
      id: "e3",
      parentId: "e2",
      timestamp: "2026-11-26T12:02:00Z",
      data: { taskId: "t1", path: "outputs/t1/report.md", summary: "淹没面积 12.4 km²" },
    } as SessionEntry);

    const state = usePlanStore.getState();
    expect(state.plansByTaskId.t1.steps).toHaveLength(1);
    expect(state.tasks.find((t) => t.taskId === "t1")?.status).toBe("done");
    expect(state.reportsByTaskId.t1).toEqual({
      path: "outputs/t1/report.md",
      summary: "淹没面积 12.4 km²",
    });
  });

  test("openMapFile 按扩展名直接打开 GeoTIFF/矢量/静态图，其余格式返回 unsupported", () => {
    expect(openMapFile("inputs/scene.tif")).toBe("opened");
    expect(openMapFile("inputs/scene2.TIFF")).toBe("opened");
    expect(openMapFile("inputs/roi.geojson")).toBe("opened");
    expect(openMapFile("outputs/preview.png")).toBe("opened");
    expect(openMapFile("inputs/raw.img")).toBe("unsupported");
    expect(openMapFile("inputs/raw.jp2")).toBe("unsupported");
    expect(openMapFile("inputs/cube.nc")).toBe("unsupported");
    expect(openMapFile("inputs/data.hdf5")).toBe("unsupported");
    expect(openMapFile("notes.txt")).toBe("unsupported");

    expect(useMapStore.getState().layers.map((l) => [l.id, l.kind, l.filePath])).toEqual([
      ["file:inputs/scene.tif", "raster", "inputs/scene.tif"],
      ["file:inputs/scene2.TIFF", "raster", "inputs/scene2.TIFF"],
      ["file:inputs/roi.geojson", "vector", "inputs/roi.geojson"],
      ["file:outputs/preview.png", "view", "outputs/preview.png"],
    ]);

    useMapStore.getState().removeLayersByPath("inputs/scene.tif");
    expect(useMapStore.getState().layers.map((l) => l.filePath)).toEqual([
      "inputs/scene2.TIFF",
      "inputs/roi.geojson",
      "outputs/preview.png",
    ]);
  });

  test("mapStore 默认不加载底图并支持图层管理与视角定位", () => {
    const store = useMapStore.getState();
    store.resetSettings();
    expect(store.basemap).toBe("none");
    expect(store.onlineStyle).toBe("img");
    expect(store.tiandituStyle).toBe("img");
    store.setOnlineStyle("vec");
    expect(useMapStore.getState().onlineStyle).toBe("vec");

    store.upsertLayer({ id: "l1", filePath: "inputs/scene.tif", name: "scene.tif", kind: "raster", visible: true, opacity: 1, order: 0 });
    store.upsertLayer({ id: "l2", filePath: "inputs/flood.geojson", name: "flood.geojson", kind: "vector", visible: true, opacity: 0.8, order: 1 });
    store.toggleLayer("l1");
    store.setOpacity("l2", 0.5);
    store.reorderLayers(["l2", "l1"]);
    store.focusBbox([116.1, 39.8, 116.5, 40.1]);
    store.setBasemap("osm");

    const state = useMapStore.getState();
    expect(state.basemap).toBe("osm");
    expect(state.focusBboxWgs84).toEqual([116.1, 39.8, 116.5, 40.1]);
    expect(state.layers.map((l) => [l.id, l.visible, l.opacity, l.order])).toEqual([
      ["l2", true, 0.5, 0],
      ["l1", false, 1, 1],
    ]);

    // 同步天地图设置、切换样式并在清除 Key 后自动回退为无底图
    state.applyMapSettings({
      tiandituToken: "tdt-key-1",
      tiandituTokenSource: "config",
      tiandituStyle: "vec",
    });
    expect(useMapStore.getState().tiandituToken).toBe("tdt-key-1");
    expect(useMapStore.getState().tiandituStyle).toBe("vec");

    useMapStore.getState().setBasemap("tianditu");
    useMapStore.getState().setTiandituStyle("img");
    expect(useMapStore.getState().tiandituStyle).toBe("img");

    // 切换项目 reset 保留已加载的全局天地图 Key，并恢复默认样式
    useMapStore.getState().reset();
    expect(useMapStore.getState().basemap).toBe("none");
    expect(useMapStore.getState().tiandituToken).toBe("tdt-key-1");
    expect(useMapStore.getState().tiandituStyle).toBe("vec");

    useMapStore.getState().setBasemap("tianditu");
    useMapStore.getState().applyMapSettings({
      tiandituToken: null,
      tiandituTokenSource: "none",
      tiandituStyle: "vec",
    });
    expect(useMapStore.getState().tiandituToken).toBeNull();
    expect(useMapStore.getState().basemap).toBe("none");
  });
});

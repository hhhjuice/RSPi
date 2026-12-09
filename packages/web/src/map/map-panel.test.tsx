import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Group from "ol/layer/Group.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useLayoutStore } from "@/stores/layout-store";
import { openMapFile, useMapStore } from "@/stores/map-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const loadLayerMock = vi.hoisted(() => vi.fn());
vi.mock("./sources", async (importOriginal) => ({ ...(await importOriginal<typeof import("./sources")>()), loadLayer: loadLayerMock }));

import { MapPanel } from "./map-panel";

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(readonly callback: ResizeObserverCallback) { MockResizeObserver.instances.push(this); }
  observe(el: Element) { this.observed.push(el); }
  unobserve() {}
  disconnect() { this.disconnected = true; }
  trigger(width = 640, height = 480) {
    const t = this.observed[0];
    if (!t) return;
    Object.defineProperty(t, "clientWidth", { configurable: true, value: width });
    Object.defineProperty(t, "clientHeight", { configurable: true, value: height });
    this.callback([], this as unknown as ResizeObserver);
  }
}

const resetAll = () => {
  useMapStore.getState().resetSettings(); useMapStore.getState().reset(); useLayoutStore.getState().reset();
  useSessionStore.setState({ activeProjectId: "p1" }); useUiRequestStore.getState().resetSessionState();
  useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
};

describe("MapPanel 底图切换与天地图引导", () => {
  beforeEach(resetAll);
  afterEach(() => { vi.restoreAllMocks(); });

  test("空地图仅 1 个添加影像按钮；在线地图样式与未配置天地图 Key 引导至设置；配置 Key 后可切换样式", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "img" });
    const first = render(<MapPanel projectId="p1" />);
    expect(screen.getAllByRole("button", { name: "添加影像" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "无底图" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "街道" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "天地图样式" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "在线地图" }));
    expect(useMapStore.getState()).toMatchObject({ basemap: "osm", onlineStyle: "img" });
    expect(screen.getByRole("group", { name: "在线地图样式" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "矢量" }));
    expect(useMapStore.getState().onlineStyle).toBe("vec");

    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: "map" });
    expect(useMapStore.getState().basemap).toBe("osm");
    first.unmount();

    resetAll();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({ tiandituToken: "tdt-demo-token", tiandituTokenSource: "config", tiandituStyle: "img" });
    render(<MapPanel projectId="p1" />);
    await act(async () => { await Promise.resolve(); });
    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useMapStore.getState()).toMatchObject({ basemap: "tianditu", tiandituStyle: "img" });
    expect(screen.getByRole("group", { name: "天地图样式" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "矢量" }));
    expect(useMapStore.getState().tiandituStyle).toBe("vec");
  });
});

describe("MapPanel with ResizeObserver (mountMap 真实渲染器路径)", () => {
  beforeEach(() => {
    MockResizeObserver.instances = []; loadLayerMock.mockReset(); resetAll();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) =>
      kind === "webgl2" ? ({ getExtension: () => ({ loseContext: vi.fn() }) } as unknown as WebGL2RenderingContext)
        : kind === "2d" ? ({ save: vi.fn(), restore: vi.fn(), scale: vi.fn(), translate: vi.fn(), transform: vi.fn(), setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), drawImage: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(), fill: vi.fn(), stroke: vi.fn(), clip: vi.fn(), createImageData: () => new ImageData(1, 1), measureText: () => ({ width: 0 }) } as unknown as CanvasRenderingContext2D)
          : null) as HTMLCanvasElement["getContext"]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  test("mountMap 挂载、切换底图并在卸载时 disconnect", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({ tiandituToken: "tk-demo", tiandituTokenSource: "config", tiandituStyle: "img" });
    const { unmount } = render(<MapPanel projectId="p1" />);
    await waitFor(() => expect(MockResizeObserver.instances.length).toBeGreaterThanOrEqual(1));
    const ro = MockResizeObserver.instances[0];
    act(() => ro.trigger(800, 600));
    await user.click(screen.getByRole("button", { name: "在线地图" }));
    await user.click(screen.getByRole("button", { name: "矢量" }));
    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useMapStore.getState()).toMatchObject({ basemap: "tianditu", onlineStyle: "vec" });
    unmount();
    expect(ro.disconnected).toBe(true);
  });

  test("直接上传打开 GeoTIFF/GeoJSON、排序/移除释放、拒绝不支持格式与跨项目切换隔离", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "img" });
    const uploadSpy = vi.spyOn(restApi, "uploadFile")
      .mockResolvedValueOnce({ path: "inputs/scene2-1.geojson" })
      .mockResolvedValueOnce({ path: "inputs/raw.hdf" });

    const disposes: Array<ReturnType<typeof vi.fn>> = [];
    loadLayerMock.mockImplementation(async (_p: string, item: { kind: string }) => {
      const dispose = vi.fn(); disposes.push(dispose);
      return item.kind === "raster"
        ? { layer: new Group(), frame: "EPSG:3857", extent: [-100, -100, 100, 100], window: vi.fn(async () => undefined), dispose }
        : { layer: new VectorLayer({ source: new VectorSource() }), frame: "EPSG:3857", extent: [-100, -100, 100, 100], dispose };
    });

    openMapFile("inputs/r1.tif");
    const view = render(<MapPanel projectId="p1" />);
    await waitFor(() => expect(loadLayerMock).toHaveBeenCalledWith("p1", expect.objectContaining({ id: "file:inputs/r1.tif", kind: "raster" }), expect.any(AbortSignal)));

    const fileInput = screen.getByLabelText("上传地图影像文件") as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, "click");
    await user.click(screen.getByRole("button", { name: "添加影像" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => MockResizeObserver.instances[0]?.trigger(640, 480));

    const vecFile = new File(['{"type":"FeatureCollection","features":[]}'], "scene2.geojson", { type: "application/geo+json" });
    await act(async () => { fireEvent.change(fileInput, { target: { files: [vecFile] } }); });
    await waitFor(() => expect(useMapStore.getState().layers).toHaveLength(2));
    expect(uploadSpy).toHaveBeenCalledWith("p1", vecFile, { autoRename: true });

    await user.click(screen.getByRole("button", { name: "下移 scene2-1.geojson" }));
    expect(useMapStore.getState().layers.map((l) => l.name)).toEqual(["scene2-1.geojson", "r1.tif"]);
    await user.click(screen.getByRole("button", { name: "移除 scene2-1.geojson" }));
    expect(useMapStore.getState().layers.map((l) => l.name)).toEqual(["r1.tif"]);
    expect(disposes.length).toBeGreaterThanOrEqual(2);

    await act(async () => { fireEvent.change(fileInput, { target: { files: [new File(["hdf"], "raw.hdf")] } }); });
    await waitFor(() => expect(useUiRequestStore.getState().notifications.at(-1)?.message).toContain("暂不支持直接在地图中预览"));
    view.unmount();

    // 跨项目切换期间上传返回不写入新项目
    resetAll();
    let resolveUpload!: (v: { path: string }) => void;
    uploadSpy.mockReset().mockImplementation(() => new Promise((r) => { resolveUpload = r; }));
    render(<MapPanel projectId="p1" />);
    fireEvent.change(screen.getByLabelText("上传地图影像文件"), { target: { files: [new File(["tiff"], "huge.tif")] } });
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    act(() => useSessionStore.setState({ activeProjectId: "p2" }));
    await act(async () => resolveUpload({ path: "inputs/huge.tif" }));
    expect(useMapStore.getState().layers).toHaveLength(0);
    expect(useUiRequestStore.getState().notifications).toHaveLength(0);
  });
});

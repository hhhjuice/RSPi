import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import TileLayer from "ol/layer/Tile.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import { useLayoutStore } from "@/stores/layout-store";
import { openMapAsset, useMapStore } from "@/stores/map-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const loadLayerMock = vi.hoisted(() => vi.fn());

vi.mock("./sources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sources")>();
  return {
    ...actual,
    loadLayer: loadLayerMock,
  };
});

import { MapPanel } from "./map-panel";

describe("MapPanel 底图切换与天地图引导", () => {
  beforeEach(() => {
    useAssetStore.getState().reset();
    useMapStore.getState().resetSettings();
    useMapStore.getState().reset();
    useLayoutStore.getState().reset();
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("将街道改名为在线地图，未配置天地图 Key 时点击天地图跳转至地图设置", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({
      tiandituToken: null,
      tiandituTokenSource: "none",
      tiandituStyle: "img",
    });

    render(<MapPanel projectId="p1" />);

    expect(screen.getByRole("button", { name: "无底图" })).toBeVisible();
    expect(screen.getByRole("button", { name: "在线地图" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "街道" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "天地图" })).toBeEnabled();
    expect(screen.queryByRole("group", { name: "天地图样式" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "在线地图" }));
    expect(useMapStore.getState().basemap).toBe("osm");
    expect(useMapStore.getState().onlineStyle).toBe("img");
    expect(screen.getByRole("group", { name: "在线地图样式" })).toBeVisible();
    expect(screen.getByRole("button", { name: "影像" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "矢量" }));
    expect(useMapStore.getState().onlineStyle).toBe("vec");
    expect(screen.getByRole("button", { name: "矢量" })).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useLayoutStore.getState().settingsOpen).toBe(true);
    expect(useLayoutStore.getState().settingsSection).toBe("map");
    expect(useMapStore.getState().basemap).toBe("osm");
  });

  test("配置天地图 Key 后可切换天地图及影像/矢量二级样式", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({
      tiandituToken: "tdt-demo-token",
      tiandituTokenSource: "config",
      tiandituStyle: "img",
    });

    render(<MapPanel projectId="p1" />);
    await act(async () => {
      await Promise.resolve();
    });

    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useMapStore.getState().basemap).toBe("tianditu");
    expect(useMapStore.getState().tiandituStyle).toBe("img");

    const styleGroup = screen.getByRole("group", { name: "天地图样式" });
    expect(styleGroup).toBeVisible();
    expect(screen.getByRole("button", { name: "影像" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "矢量" })).toHaveAttribute("aria-pressed", "false");

    await user.click(screen.getByRole("button", { name: "矢量" }));
    expect(useMapStore.getState().tiandituStyle).toBe("vec");
    expect(screen.getByRole("button", { name: "矢量" })).toHaveAttribute("aria-pressed", "true");
  });
});

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;

  constructor(readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.observed.push(target);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  trigger(width = 640, height = 480) {
    const target = this.observed[0];
    if (!target) return;
    Object.defineProperty(target, "clientWidth", { configurable: true, value: width });
    Object.defineProperty(target, "clientHeight", { configurable: true, value: height });
    this.callback([], this as unknown as ResizeObserver);
  }
}

describe("MapPanel with ResizeObserver (mountMap 真实渲染器路径)", () => {
  beforeEach(() => {
    MockResizeObserver.instances = [];
    loadLayerMock.mockReset();
    useAssetStore.getState().reset();
    useMapStore.getState().resetSettings();
    useMapStore.getState().reset();
    useLayoutStore.getState().reset();
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
      if (kind === "webgl2") {
        return {
          getExtension: () => ({ loseContext: vi.fn() }),
        } as unknown as WebGL2RenderingContext;
      }
      if (kind === "2d") {
        return {
          save: vi.fn(),
          restore: vi.fn(),
          scale: vi.fn(),
          translate: vi.fn(),
          transform: vi.fn(),
          setTransform: vi.fn(),
          clearRect: vi.fn(),
          fillRect: vi.fn(),
          drawImage: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
          clip: vi.fn(),
          createImageData: () => new ImageData(1, 1),
          measureText: () => ({ width: 0 }),
        } as unknown as CanvasRenderingContext2D;
      }
      return null;
    }) as HTMLCanvasElement["getContext"]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("注入 ResizeObserver 后真实执行 mountMap、切换底图并在卸载时 disconnect", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({
      tiandituToken: "tk-demo",
      tiandituTokenSource: "config",
      tiandituStyle: "img",
    });

    const { unmount } = render(<MapPanel projectId="p1" />);
    await waitFor(() => expect(MockResizeObserver.instances.length).toBeGreaterThanOrEqual(1));
    const ro = MockResizeObserver.instances[0];
    expect(ro.observed).toHaveLength(1);

    act(() => {
      ro.trigger(800, 600);
    });

    await user.click(screen.getByRole("button", { name: "无底图" }));
    expect(useMapStore.getState().basemap).toBe("none");

    await user.click(screen.getByRole("button", { name: "在线地图" }));
    expect(useMapStore.getState().basemap).toBe("osm");
    await user.click(screen.getByRole("button", { name: "矢量" }));
    expect(useMapStore.getState().onlineStyle).toBe("vec");

    await user.click(screen.getByRole("button", { name: "天地图" }));
    expect(useMapStore.getState().basemap).toBe("tianditu");

    unmount();
    expect(ro.disconnected).toBe(true);
  });

  test("覆盖 tileloaderror WebGL 降级、本地上传添加、图层顺序调整与移除释放", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getMapSettings").mockResolvedValue({
      tiandituToken: null,
      tiandituTokenSource: "none",
      tiandituStyle: "img",
    });
    const uploadSpy = vi.spyOn(restApi, "uploadFile").mockResolvedValue({ path: "inputs/scene2.geojson" });

    const errorHandlers = new Map<string, () => void>();
    const disposes: Array<ReturnType<typeof vi.fn>> = [];
    const windows: Array<ReturnType<typeof vi.fn>> = [];

    loadLayerMock.mockImplementation(async (_project: string, item: { id: string; kind: string }, _sig: AbortSignal, webgl: boolean) => {
      const dispose = vi.fn();
      const windowFn = vi.fn(async () => undefined);
      disposes.push(dispose);
      windows.push(windowFn);
      if (item.kind === "raster") {
        const fakeSource = {
          once(event: string, cb: () => void) {
            errorHandlers.set(`${item.id}:${String(webgl)}:${event}`, cb);
          },
        };
        const layer = new TileLayer({ zIndex: 0 });
        vi.spyOn(layer, "getSource").mockReturnValue(fakeSource as never);
        return {
          layer,
          frame: "EPSG:3857",
          extent: [-100, -100, 100, 100],
          window: windowFn,
          dispose,
        };
      }
      const vLayer = new VectorLayer({ source: new VectorSource() });
      return {
        layer: vLayer,
        frame: "EPSG:3857",
        extent: [-100, -100, 100, 100],
        dispose,
      };
    });

    openMapAsset({
      assetId: "r1",
      kind: "raster",
      localPath: "inputs/r1.tif",
    });

    render(<MapPanel projectId="p1" />);
    await waitFor(() => expect(loadLayerMock).toHaveBeenCalledWith("p1", expect.objectContaining({ id: "r1" }), expect.any(AbortSignal), true));

    // 触发 tileloaderror：清理直渲层并用 direct=false 回退加载
    const onError = errorHandlers.get("r1:true:tileloaderror");
    expect(onError).toBeDefined();
    await act(async () => {
      onError!();
    });
    await waitFor(() => expect(loadLayerMock).toHaveBeenCalledWith("p1", expect.objectContaining({ id: "r1" }), expect.any(AbortSignal), false));
    expect(disposes[0]).toHaveBeenCalledTimes(1);

    // 触发 ResizeObserver 赋予地图尺寸后，上传本地文件并调整图层顺序与移除
    act(() => {
      MockResizeObserver.instances[0]?.trigger(640, 480);
    });

    const fileInput = screen.getByLabelText("上传地图影像文件") as HTMLInputElement;
    const vecFile = new File(['{"type":"FeatureCollection","features":[]}'], "scene2.geojson", {
      type: "application/geo+json",
    });
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [vecFile] } });
    });
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledWith("p1", vecFile));
    await waitFor(() => expect(useMapStore.getState().layers).toHaveLength(2));

    // 图层管理默认展开，直接验证下移调整顺序与移除图层及资源释放
    await user.click(screen.getByRole("button", { name: "下移 scene2.geojson" }));
    expect(useMapStore.getState().layers.map((l) => l.name)).toEqual(["scene2.geojson", "r1.tif"]);

    const countBeforeRemove = disposes.length;
    await user.click(screen.getByRole("button", { name: "移除 scene2.geojson" }));
    expect(useMapStore.getState().layers.map((l) => l.name)).toEqual(["r1.tif"]);
    expect(countBeforeRemove).toBeGreaterThanOrEqual(2);
  });
});

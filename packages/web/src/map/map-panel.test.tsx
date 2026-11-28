import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useAssetStore } from "@/stores/asset-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useMapStore } from "@/stores/map-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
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

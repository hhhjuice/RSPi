import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_SIDEBAR_WIDTH, DEFAULT_WORKSPACE_WIDTH, fitWorkspaceWidth,
  MAX_SIDEBAR_WIDTH, maxWorkspaceWidth, MIN_CHAT_WIDTH, MIN_SIDEBAR_WIDTH, MIN_WORKSPACE_WIDTH, useLayoutStore,
} from "./layout-store.js";

describe("layout-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useLayoutStore.getState().reset();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  });
  afterEach(() => { window.localStorage.clear(); vi.restoreAllMocks(); });

  test("宽度约束、折叠切换、设置弹窗状态与 localStorage 持久化", () => {
    const exp = 1280 - 256 - MIN_CHAT_WIDTH - 48;
    expect(maxWorkspaceWidth(256, false)).toBe(exp);
    expect(maxWorkspaceWidth(256, true)).toBe(1280 - MIN_CHAT_WIDTH - 48);
    expect(fitWorkspaceWidth(200, 256, false)).toBe(MIN_WORKSPACE_WIDTH);
    expect(fitWorkspaceWidth(1200, 256, false)).toBe(exp);

    const s = useLayoutStore.getState();
    s.setSidebarWidth(100); expect(useLayoutStore.getState().sidebarWidth).toBe(MIN_SIDEBAR_WIDTH);
    s.setSidebarWidth(999); expect(useLayoutStore.getState().sidebarWidth).toBe(MAX_SIDEBAR_WIDTH);
    s.resetSidebarWidth(); expect(useLayoutStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);
    s.setWorkspaceWidth(2000); expect(useLayoutStore.getState().workspaceWidth).toBe(1280 - DEFAULT_SIDEBAR_WIDTH - MIN_CHAT_WIDTH - 48);

    s.setSidebarCollapsed(true); expect(useLayoutStore.getState().sidebarCollapsed).toBe(true);
    s.toggleSidebar(); expect(useLayoutStore.getState().sidebarCollapsed).toBe(false);
    s.toggleWorkspace(); expect(useLayoutStore.getState().workspaceCollapsed).toBe(true);
    s.setWorkspaceCollapsed(false); s.resetWorkspaceWidth();
    expect(useLayoutStore.getState()).toMatchObject({ workspaceCollapsed: false, workspaceWidth: DEFAULT_WORKSPACE_WIDTH });

    s.openSettings("mcp"); expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: true, settingsSection: "mcp" });
    s.setSettingsSection("map"); s.closeSettings();
    expect(useLayoutStore.getState()).toMatchObject({ settingsOpen: false, settingsSection: "map" });
    s.openSettings();
    expect(useLayoutStore.getState().settingsSection).toBe("appearance");
    expect(JSON.parse(window.localStorage.getItem("rspi.web.layout.v1") ?? "{}")).toMatchObject({ workspaceWidth: DEFAULT_WORKSPACE_WIDTH, sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
  });

  test("损坏 JSON 回退默认布局，合法持久化按边界 clamp 恢复", async () => {
    try {
      window.localStorage.setItem("rspi.web.layout.v1", "{corrupted");
      vi.resetModules();
      expect((await import("./layout-store.js")).useLayoutStore.getState()).toMatchObject({
        sidebarWidth: DEFAULT_SIDEBAR_WIDTH, workspaceWidth: DEFAULT_WORKSPACE_WIDTH, sidebarCollapsed: false, workspaceCollapsed: false,
      });
      window.localStorage.setItem("rspi.web.layout.v1", JSON.stringify({ sidebarWidth: 999, workspaceWidth: 100, sidebarCollapsed: true, workspaceCollapsed: true }));
      vi.resetModules();
      expect((await import("./layout-store.js")).useLayoutStore.getState()).toMatchObject({
        sidebarWidth: MAX_SIDEBAR_WIDTH, workspaceWidth: MIN_WORKSPACE_WIDTH, sidebarCollapsed: true, workspaceCollapsed: true,
      });
    } finally { window.localStorage.clear(); vi.resetModules(); }
  });
});

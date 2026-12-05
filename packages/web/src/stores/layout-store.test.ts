import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_WORKSPACE_WIDTH,
  fitWorkspaceWidth,
  MAX_SIDEBAR_WIDTH,
  maxWorkspaceWidth,
  MIN_CHAT_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_WORKSPACE_WIDTH,
  useLayoutStore,
} from "./layout-store.js";

describe("layout-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useLayoutStore.getState().reset();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  test("maxWorkspaceWidth 与 fitWorkspaceWidth 遵循侧栏与最小对话宽度约束", () => {
    const expectedExpanded = 1280 - 256 - MIN_CHAT_WIDTH - 48;
    const expectedCollapsed = 1280 - MIN_CHAT_WIDTH - 48;
    expect(maxWorkspaceWidth(256, false)).toBe(expectedExpanded);
    expect(maxWorkspaceWidth(256, true)).toBe(expectedCollapsed);
    expect(fitWorkspaceWidth(200, 256, false)).toBe(MIN_WORKSPACE_WIDTH);
    expect(fitWorkspaceWidth(1200, 256, false)).toBe(expectedExpanded);
  });

  test("侧栏宽度 clamp、收缩切换、工作区宽度自适应与设置弹窗状态更新并持久化", () => {
    const store = useLayoutStore.getState();

    store.setSidebarWidth(100);
    expect(useLayoutStore.getState().sidebarWidth).toBe(MIN_SIDEBAR_WIDTH);

    store.setSidebarWidth(999);
    expect(useLayoutStore.getState().sidebarWidth).toBe(MAX_SIDEBAR_WIDTH);

    store.resetSidebarWidth();
    expect(useLayoutStore.getState().sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);

    store.setWorkspaceWidth(2000);
    expect(useLayoutStore.getState().workspaceWidth).toBe(1280 - DEFAULT_SIDEBAR_WIDTH - MIN_CHAT_WIDTH - 48);

    store.setSidebarCollapsed(true);
    expect(useLayoutStore.getState().sidebarCollapsed).toBe(true);
    store.toggleSidebar();
    expect(useLayoutStore.getState().sidebarCollapsed).toBe(false);

    store.toggleWorkspace();
    expect(useLayoutStore.getState().workspaceCollapsed).toBe(true);
    store.setWorkspaceCollapsed(false);
    expect(useLayoutStore.getState().workspaceCollapsed).toBe(false);
    store.resetWorkspaceWidth();
    expect(useLayoutStore.getState().workspaceWidth).toBe(DEFAULT_WORKSPACE_WIDTH);

    store.openSettings("mcp");
    expect(useLayoutStore.getState().settingsOpen).toBe(true);
    expect(useLayoutStore.getState().settingsSection).toBe("mcp");
    store.setSettingsSection("map");
    expect(useLayoutStore.getState().settingsSection).toBe("map");
    store.closeSettings();
    expect(useLayoutStore.getState().settingsOpen).toBe(false);

    const saved = JSON.parse(window.localStorage.getItem("rspi.web.layout.v1") ?? "{}");
    expect(saved.workspaceWidth).toBe(DEFAULT_WORKSPACE_WIDTH);
    expect(saved.sidebarWidth).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  test("localStorage 损坏 JSON 时初始化安全回退默认布局，合法持久化按边界 clamp 恢复", async () => {
    try {
      window.localStorage.setItem("rspi.web.layout.v1", "{corrupted-json");
      vi.resetModules();
      const corruptedMod = await import("./layout-store.js");
      expect(corruptedMod.useLayoutStore.getState()).toMatchObject({
        sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
        workspaceWidth: DEFAULT_WORKSPACE_WIDTH,
        sidebarCollapsed: false,
        workspaceCollapsed: false,
      });

      window.localStorage.setItem(
        "rspi.web.layout.v1",
        JSON.stringify({
          sidebarWidth: 999,
          workspaceWidth: 100,
          sidebarCollapsed: true,
          workspaceCollapsed: true,
        }),
      );
      vi.resetModules();
      const clampedMod = await import("./layout-store.js");
      expect(clampedMod.useLayoutStore.getState()).toMatchObject({
        sidebarWidth: MAX_SIDEBAR_WIDTH,
        workspaceWidth: MIN_WORKSPACE_WIDTH,
        sidebarCollapsed: true,
        workspaceCollapsed: true,
      });
    } finally {
      window.localStorage.clear();
      vi.resetModules();
    }
  });
});

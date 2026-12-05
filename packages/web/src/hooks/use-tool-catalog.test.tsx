import { renderHook, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useToolCatalog } from "./use-tool-catalog.js";

describe("useToolCatalog", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("拉取静态目录并与 MCP 工具规范化合并去重，支持工作区失效与 reload 刷新", async () => {
    const getToolCatalog = vi
      .spyOn(restApi, "getToolCatalog")
      .mockResolvedValue({
        tools: [
          { id: "read", label: "读取文件", group: "builtin" },
          { id: "mcp__my_srv__flood", label: "内置已有标签", group: "mcp", server: "my-srv" },
        ],
      });
    const getMcpSettings = vi
      .spyOn(restApi, "getMcpSettings")
      .mockResolvedValueOnce({
        errorCount: 0,
        servers: [
          { name: "my-srv", enabled: true, state: "connected", tools: ["flood", "ndvi"] },
        ],
      })
      .mockResolvedValueOnce({
        errorCount: 0,
        servers: [
          { name: "my-srv", enabled: true, state: "connected", tools: ["flood", "ndvi", "dem"] },
        ],
      });

    const { result } = renderHook(() => useToolCatalog("p1", true));

    await waitFor(() => expect(result.current.mcpLoading).toBe(false));
    expect(getToolCatalog).toHaveBeenCalledWith("p1");
    expect(getMcpSettings).toHaveBeenCalledWith("p1");
    expect(result.current.items.map((item) => item.id)).toEqual([
      "read",
      "mcp__my_srv__flood",
      "mcp__my_srv__ndvi",
    ]);
    // 保留 baseItems 中已有条目，不重复加入同名连接器工具
    expect(result.current.items.find((item) => item.id === "mcp__my_srv__flood")?.label).toBe("内置已有标签");

    // 触发 settings/mcp 失效后应自动重载新增工具
    await act(async () => {
      useWorkspaceStore.getState().invalidate(["settings/mcp"], false);
    });
    await waitFor(() =>
      expect(result.current.items.some((item) => item.id === "mcp__my_srv__dem")).toBe(true),
    );

    // 手动 reload 再次触发请求
    act(() => {
      result.current.reload();
    });
    await waitFor(() => expect(getToolCatalog).toHaveBeenCalledTimes(3));
  });

  test("enabled=false 不发起请求，接口拒绝时清空并复位 mcpLoading", async () => {
    const getToolCatalog = vi.spyOn(restApi, "getToolCatalog").mockRejectedValue(new Error("down"));
    const getMcpSettings = vi.spyOn(restApi, "getMcpSettings").mockRejectedValue(new Error("down"));

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useToolCatalog("p1", enabled),
      { initialProps: { enabled: false } },
    );

    expect(getToolCatalog).not.toHaveBeenCalled();
    expect(getMcpSettings).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);

    rerender({ enabled: true });
    await waitFor(() => expect(getToolCatalog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.mcpLoading).toBe(false));
    expect(result.current.items).toEqual([]);
  });
});

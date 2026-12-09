import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { useToolCatalog } from "./use-tool-catalog.js";

describe("useToolCatalog", () => {
  beforeEach(() => { useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 }); });
  afterEach(() => { vi.restoreAllMocks(); });

  test("合并静态目录与 MCP 工具去重，支持工作区失效与手动 reload", async () => {
    const getCatalog = vi.spyOn(restApi, "getToolCatalog").mockResolvedValue({
      tools: [{ id: "read", label: "读取文件", group: "builtin" }, { id: "mcp__my_srv__flood", label: "内置已有标签", group: "mcp", server: "my-srv" }],
    });
    const getMcp = vi.spyOn(restApi, "getMcpSettings")
      .mockResolvedValueOnce({ errorCount: 0, servers: [{ name: "my-srv", enabled: true, state: "connected", tools: ["flood", "ndvi"] }] })
      .mockResolvedValueOnce({ errorCount: 0, servers: [{ name: "my-srv", enabled: true, state: "connected", tools: ["flood", "ndvi", "dem"] }] });

    const { result } = renderHook(() => useToolCatalog("p1", true));
    await waitFor(() => expect(result.current.mcpLoading).toBe(false));
    expect(getCatalog).toHaveBeenCalledWith("p1");
    expect(getMcp).toHaveBeenCalledWith("p1");
    expect(result.current.items.map((i) => i.id)).toEqual(["read", "mcp__my_srv__flood", "mcp__my_srv__ndvi"]);
    expect(result.current.items.find((i) => i.id === "mcp__my_srv__flood")?.label).toBe("内置已有标签");

    await act(async () => useWorkspaceStore.getState().invalidate(["settings/mcp"], false));
    await waitFor(() => expect(result.current.items.some((i) => i.id === "mcp__my_srv__dem")).toBe(true));

    act(() => result.current.reload());
    await waitFor(() => expect(getCatalog).toHaveBeenCalledTimes(3));
  });

  test("enabled=false 不发起请求，接口拒绝时清空并复位 mcpLoading", async () => {
    const getCatalog = vi.spyOn(restApi, "getToolCatalog").mockRejectedValue(new Error("down"));
    const getMcp = vi.spyOn(restApi, "getMcpSettings").mockRejectedValue(new Error("down"));
    const { result, rerender } = renderHook(({ enabled }: { enabled: boolean }) => useToolCatalog("p1", enabled), { initialProps: { enabled: false } });
    expect(getCatalog).not.toHaveBeenCalled();
    expect(getMcp).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);

    rerender({ enabled: true });
    await waitFor(() => expect(getCatalog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.mcpLoading).toBe(false));
    expect(result.current.items).toEqual([]);
  });
});

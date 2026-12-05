import { renderHook, act } from "@testing-library/react";
import { beforeEach, describe, expect, test } from "vitest";
import { useWorkspaceStore, useWorkspaceVersion } from "./workspace-store.js";

describe("workspace-store", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
  });

  test("invalidate 规范化路径并默认向上冒泡父目录与根目录", () => {
    useWorkspaceStore.getState().invalidate(["./inputs//sub/scene.tif/"]);
    const versions = useWorkspaceStore.getState().versions;

    expect(versions["inputs/sub/scene.tif"]).toBe(1);
    expect(versions["inputs/sub"]).toBe(1);
    expect(versions["inputs"]).toBe(1);
    expect(versions["."]).toBe(1);
  });

  test("includeDirectories=false 时仅精确失效目标键而不污染父目录或根目录", () => {
    useWorkspaceStore.getState().invalidate(["settings/mcp", "settings/project-trust"], false);
    const versions = useWorkspaceStore.getState().versions;

    expect(versions["settings/mcp"]).toBe(1);
    expect(versions["settings/project-trust"]).toBe(1);
    expect(versions["settings"]).toBeUndefined();
    expect(versions["."]).toBeUndefined();
  });

  test("useWorkspaceVersion、showMap、insertFile 与 reconnectVersion 响应状态变更", () => {
    const { result } = renderHook(() => useWorkspaceVersion("settings/mcp"));
    expect(result.current).toBe(0);

    act(() => {
      useWorkspaceStore.getState().invalidate(["settings/mcp"], false);
    });
    expect(result.current).toBe(1);

    act(() => {
      useWorkspaceStore.setState((s) => ({ reconnectVersion: s.reconnectVersion + 1 }));
    });
    expect(result.current).toBe(2);

    act(() => {
      useWorkspaceStore.getState().showMap();
      useWorkspaceStore.getState().insertFile("outputs/res.tif");
    });
    expect(useWorkspaceStore.getState().mapRequest).toBe(1);
    expect(useWorkspaceStore.getState().fileReference).toEqual({ path: "outputs/res.tif" });
  });
});

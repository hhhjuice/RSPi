import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, test } from "vitest";
import { useWorkspaceStore, useWorkspaceVersion } from "./workspace-store.js";

describe("workspace-store", () => {
  beforeEach(() => { useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 }); });

  test("invalidate 规范化与目录冒泡/精准失效，hook 与快捷动作响应变更", () => {
    useWorkspaceStore.getState().invalidate(["./inputs//sub/scene.tif/"]);
    expect(useWorkspaceStore.getState().versions).toMatchObject({ "inputs/sub/scene.tif": 1, "inputs/sub": 1, inputs: 1, ".": 1 });

    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0 });
    const { result } = renderHook(() => useWorkspaceVersion("settings/mcp"));
    expect(result.current).toBe(0);
    act(() => useWorkspaceStore.getState().invalidate(["settings/mcp", "settings/project-trust"], false));
    expect(result.current).toBe(1);
    expect(useWorkspaceStore.getState().versions.settings).toBeUndefined();
    expect(useWorkspaceStore.getState().versions["."]).toBeUndefined();

    act(() => useWorkspaceStore.setState((s) => ({ reconnectVersion: s.reconnectVersion + 1 })));
    expect(result.current).toBe(2);
    act(() => { useWorkspaceStore.getState().showMap(); useWorkspaceStore.getState().insertFile("outputs/res.tif"); });
    expect(useWorkspaceStore.getState()).toMatchObject({ mapRequest: 1, fileReference: { path: "outputs/res.tif" } });
  });
});

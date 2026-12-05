import type { GeoAsset, Plan, SessionEntry } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dispatchServerMessage, extractPermissionMode, replayCustomEntries } from "./event-router.js";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

function customEntry(id: string, customType: string, data: unknown): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-12-05T12:00:00.000Z",
    customType,
    data,
  } as SessionEntry;
}

describe("event-router", () => {
  const originalInvalidate = useWorkspaceStore.getState().invalidate;

  beforeEach(() => {
    useChatStore.getState().reset();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    useWorkspaceStore.setState({
      versions: Object.create(null),
      reconnectVersion: 0,
      invalidate: originalInvalidate,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useWorkspaceStore.setState({ invalidate: originalInvalidate });
  });

  test("extractPermissionMode 提取最后一条有效的 rspi-permission 权限模式", () => {
    expect(
      extractPermissionMode([
        customEntry("1", "rspi-permission", { mode: "yolo" }),
        customEntry("2", "rspi-permission", { mode: "invalid" }),
        customEntry("3", "rspi-permission", { mode: "default" }),
      ]),
    ).toBe("default");
    expect(extractPermissionMode([])).toBeUndefined();
  });

  test("replayCustomEntries 回放计划/任务/资产/报告，触发精确工作区失效并忽略 global memory", () => {
    const onLedgerReplay = vi.fn();
    const invalidateSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");

    const plan: Plan = {
      taskId: "t1",
      goal: "洪水提取",
      status: "running",
      inputs: [],
      steps: [],
      revisions: [],
    };
    const asset: GeoAsset = {
      assetId: "a1",
      kind: "raster",
      localPath: "outputs/flood.tif",
    };

    replayCustomEntries(
      [
        customEntry("e1", "rspi-plan", plan),
        customEntry("e2", "rspi-task", { taskId: "t1" }),
        customEntry("e3", "rspi-report", { taskId: "t1", path: "reports/summary.md" }),
        customEntry("e4", "rspi-asset", asset),
        customEntry("e5", "rspi-files", { paths: ["inputs/dem.tif"] }),
        customEntry("e6", "rspi-memory", { path: "lessons.md", scope: "project" }),
        customEntry("e7", "rspi-memory", { path: "global.md", scope: "global" }),
        customEntry("e8", "rspi-settings", { section: "mcp" }),
      ],
      "history",
      onLedgerReplay,
    );

    expect(usePlanStore.getState().plansByTaskId["t1"]?.goal).toBe("洪水提取");
    expect(useAssetStore.getState().assets.map((a) => a.assetId)).toEqual(["a1"]);
    expect(onLedgerReplay).toHaveBeenCalledWith("t1");
    expect(onLedgerReplay).toHaveBeenCalledWith();

    expect(invalidateSpy).toHaveBeenCalledWith(["inputs/dem.tif"]);
    expect(invalidateSpy).toHaveBeenCalledWith([".pi/rspi/memory/lessons.md"]);
    expect(invalidateSpy).not.toHaveBeenCalledWith([".pi/rspi/memory/global.md"]);
    expect(invalidateSpy).toHaveBeenCalledWith(["settings/mcp"], false);
    expect(invalidateSpy).toHaveBeenCalledWith([
      "outputs/t1/plan.json",
      "reports/summary.md",
      "outputs/flood.tif",
    ]);
  });

  test("dispatchServerMessage 分发 history/event/project_change/session_state/ui_resolved/command_error", () => {
    const callbacks = {
      onCursor: vi.fn(),
      onSessionState: vi.fn(),
      onSessionRenamed: vi.fn(),
      onPermissionMode: vi.fn(),
      onCommandError: vi.fn(),
      onRefreshSessions: vi.fn(),
      onProjectTrustChange: vi.fn(),
      onCustomMessageEnd: vi.fn(),
      onLedgerReplay: vi.fn(),
    };
    const invalidateSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");

    // project_change: project-trust 仅触发信任刷新回调，其他 settings 节触发工作区精准失效
    dispatchServerMessage(
      "s1",
      {
        type: "project_change",
        change: { customType: "rspi-settings", data: { section: "project-trust" } },
      } as never,
      callbacks,
    );
    expect(callbacks.onProjectTrustChange).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    dispatchServerMessage(
      "s1",
      {
        type: "project_change",
        change: { customType: "rspi-settings", data: { section: "mcp" } },
      } as never,
      callbacks,
    );
    expect(invalidateSpy).toHaveBeenCalledWith(["settings/mcp"], false);

    // history
    dispatchServerMessage(
      "s1",
      {
        type: "history",
        seq: 5,
        leafId: "e1",
        entries: [customEntry("e1", "rspi-permission", { mode: "yolo" })],
      } as never,
      callbacks,
    );
    expect(callbacks.onCursor).toHaveBeenCalledWith({ lastSeq: 5, lastEntryId: "e1" });
    expect(callbacks.onPermissionMode).toHaveBeenCalledWith("s1", "yolo");

    // event: session_info_changed + agent_settled + tool_execution_end(write) + custom message_end
    dispatchServerMessage(
      "s1",
      {
        type: "event",
        seq: 6,
        payload: { type: "session_info_changed", name: "新会话名" },
      } as never,
      callbacks,
    );
    expect(callbacks.onSessionRenamed).toHaveBeenCalledWith("s1", "新会话名");

    dispatchServerMessage(
      "s1",
      {
        type: "event",
        seq: 7,
        payload: { type: "agent_settled" },
      } as never,
      callbacks,
    );
    expect(callbacks.onRefreshSessions).toHaveBeenCalledTimes(1);

    dispatchServerMessage(
      "s1",
      {
        type: "event",
        seq: 8,
        payload: {
          type: "tool_execution_start",
          toolCallId: "tc-write",
          toolName: "write",
          args: { path: "outputs/res.geojson" },
        },
      } as never,
      callbacks,
    );
    dispatchServerMessage(
      "s1",
      {
        type: "event",
        seq: 9,
        payload: {
          type: "tool_execution_end",
          toolCallId: "tc-write",
          toolName: "write",
          isError: false,
          result: { content: [] },
        },
      } as never,
      callbacks,
    );
    expect(invalidateSpy).toHaveBeenCalledWith(["outputs/res.geojson"]);

    dispatchServerMessage(
      "s1",
      {
        type: "event",
        seq: 10,
        payload: { type: "message_end", message: { role: "custom", display: true } },
      } as never,
      callbacks,
    );
    expect(callbacks.onCustomMessageEnd).toHaveBeenCalledTimes(1);

    // session_state, ui_request, ui_resolved, command_error
    dispatchServerMessage(
      "s1",
      { type: "session_state", state: { status: "idle", pendingUiCount: 0 } },
      callbacks,
    );
    expect(callbacks.onSessionState).toHaveBeenCalledWith("s1", { status: "idle", pendingUiCount: 0 });

    dispatchServerMessage(
      "s1",
      {
        type: "ui_request",
        request: { type: "extension_ui_request", id: "u1", method: "confirm", title: "确认", message: "m" },
      },
      callbacks,
    );
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);

    dispatchServerMessage("s1", { type: "ui_resolved", id: "u1" }, callbacks);
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(0);
    expect(callbacks.onRefreshSessions).toHaveBeenCalledTimes(2);

    dispatchServerMessage("s1", { type: "command_error", message: "未知命令" }, callbacks);
    expect(callbacks.onCommandError).toHaveBeenCalledWith("未知命令");
  });
});

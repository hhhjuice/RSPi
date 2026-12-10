import type { Plan, SessionEntry } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { dispatchServerMessage, extractPermissionMode, replayCustomEntries } from "./event-router.js";

const customEntry = (id: string, customType: string, data: unknown) =>
  ({ type: "custom", id, parentId: null, timestamp: "2026-12-05T12:00:00.000Z", customType, data }) as SessionEntry;

describe("event-router", () => {
  const originalInvalidate = useWorkspaceStore.getState().invalidate;
  beforeEach(() => {
    useChatStore.getState().reset();
    usePlanStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0, invalidate: originalInvalidate });
  });
  afterEach(() => { vi.restoreAllMocks(); useWorkspaceStore.setState({ invalidate: originalInvalidate }); });

  test("extractPermissionMode 提取最后一条有效的 rspi-permission 权限模式", () => {
    expect(extractPermissionMode([
      customEntry("1", "rspi-permission", { mode: "yolo" }),
      customEntry("2", "rspi-permission", { mode: "invalid" }),
      customEntry("3", "rspi-permission", { mode: "default" }),
    ])).toBe("default");
    expect(extractPermissionMode([])).toBeUndefined();
  });

  test("replayCustomEntries 回放计划/任务/报告并对 rspi-asset 触发缓存失效，忽略 global memory", () => {
    const onLedgerReplay = vi.fn();
    const invalidateSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");
    const plan: Plan = { taskId: "t1", goal: "洪水提取", status: "running", inputs: [], steps: [], revisions: [] };
    replayCustomEntries([
      customEntry("e1", "rspi-plan", plan),
      customEntry("e2", "rspi-task", { taskId: "t1" }),
      customEntry("e3", "rspi-report", { taskId: "t1", path: "reports/summary.md" }),
      customEntry("e4", "rspi-asset", { assetId: "a1", kind: "raster", localPath: "outputs/flood.tif" }),
      customEntry("e5", "rspi-files", { paths: ["inputs/dem.tif"] }),
      customEntry("e6", "rspi-memory", { path: "lessons.md", scope: "project" }),
      customEntry("e7", "rspi-memory", { path: "global.md", scope: "global" }),
      customEntry("e8", "rspi-settings", { section: "mcp" }),
    ], "history", onLedgerReplay);

    expect(usePlanStore.getState().plansByTaskId.t1?.goal).toBe("洪水提取");
    expect(onLedgerReplay).toHaveBeenCalledWith("t1");
    expect(onLedgerReplay).not.toHaveBeenCalledWith();
    expect(invalidateSpy).toHaveBeenCalledWith(["inputs/dem.tif"]);
    expect(invalidateSpy).toHaveBeenCalledWith([".pi/rspi/memory/lessons.md"]);
    expect(invalidateSpy).not.toHaveBeenCalledWith([".pi/rspi/memory/global.md"]);
    expect(invalidateSpy).toHaveBeenCalledWith(["settings/mcp"], false);
    expect(invalidateSpy).toHaveBeenCalledWith(["outputs/t1/plan.json", "reports/summary.md", "outputs/flood.tif"]);
  });

  test("dispatchServerMessage 分发 history/event/project_change/session_state/ui_resolved/command_error", () => {
    const cb = {
      onCursor: vi.fn(), onSessionState: vi.fn(), onSessionRenamed: vi.fn(), onPermissionMode: vi.fn(),
      onCommandError: vi.fn(), onRefreshSessions: vi.fn(), onProjectTrustChange: vi.fn(), onCustomMessageEnd: vi.fn(), onLedgerReplay: vi.fn(),
    };
    const invalidateSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");

    dispatchServerMessage("s1", { type: "project_change", change: { customType: "rspi-settings", data: { section: "project-trust" } } } as never, cb);
    expect(cb.onProjectTrustChange).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    dispatchServerMessage("s1", { type: "project_change", change: { customType: "rspi-settings", data: { section: "mcp" } } } as never, cb);
    expect(invalidateSpy).toHaveBeenCalledWith(["settings/mcp"], false);

    dispatchServerMessage("s1", { type: "history", seq: 5, leafId: "e1", entries: [customEntry("e1", "rspi-permission", { mode: "yolo" })] } as never, cb);
    expect(cb.onCursor).toHaveBeenCalledWith({ lastSeq: 5, lastEntryId: "e1" });
    expect(cb.onPermissionMode).toHaveBeenCalledWith("s1", "yolo");

    dispatchServerMessage("s1", { type: "event", seq: 6, payload: { type: "session_info_changed", name: "新会话名" } } as never, cb);
    expect(cb.onSessionRenamed).toHaveBeenCalledWith("s1", "新会话名");
    dispatchServerMessage("s1", { type: "event", seq: 7, payload: { type: "agent_settled" } } as never, cb);
    expect(cb.onRefreshSessions).toHaveBeenCalledTimes(1);

    dispatchServerMessage("s1", { type: "event", seq: 8, payload: { type: "tool_execution_start", toolCallId: "tc-write", toolName: "write", args: { path: "outputs/res.geojson" } } } as never, cb);
    dispatchServerMessage("s1", { type: "event", seq: 9, payload: { type: "tool_execution_end", toolCallId: "tc-write", toolName: "write", isError: false, result: { content: [] } } } as never, cb);
    expect(invalidateSpy).toHaveBeenCalledWith(["outputs/res.geojson"]);

    dispatchServerMessage("s1", { type: "event", seq: 10, payload: { type: "message_end", message: { role: "custom", display: true } } } as never, cb);
    expect(cb.onCustomMessageEnd).toHaveBeenCalledTimes(1);

    dispatchServerMessage("s1", { type: "session_state", state: { status: "idle", pendingUiCount: 0 } }, cb);
    expect(cb.onSessionState).toHaveBeenCalledWith("s1", { status: "idle", pendingUiCount: 0 });
    dispatchServerMessage("s1", { type: "ui_request", request: { type: "extension_ui_request", id: "u1", method: "confirm", title: "确认", message: "m" } }, cb);
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);
    dispatchServerMessage("s1", { type: "ui_resolved", id: "u1" }, cb);
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(0);
    expect(cb.onRefreshSessions).toHaveBeenCalledTimes(2);
    dispatchServerMessage("s1", { type: "command_error", message: "未知命令" }, cb);
    expect(cb.onCommandError).toHaveBeenCalledWith("未知命令");
  });

  test("session_state 为 idle(无待审批) 或 reclaimed 时收口未闭合工具；running 或存在待审批时保持 running", () => {
    dispatchServerMessage("s1", { type: "event", seq: 1, payload: { type: "tool_execution_start", toolCallId: "tc-1", toolName: "geo_band_stats", args: { asset: "a20" } } } as never);
    dispatchServerMessage("s1", { type: "session_state", state: { status: "running", pendingUiCount: 0 } });
    expect(useChatStore.getState().toolCalls["tc-1"].status).toBe("running");

    dispatchServerMessage("s1", { type: "session_state", state: { status: "idle", pendingUiCount: 1 } });
    expect(useChatStore.getState().toolCalls["tc-1"].status).toBe("running");

    dispatchServerMessage("s1", { type: "session_state", state: { status: "idle", pendingUiCount: 0 } });
    expect(useChatStore.getState().toolCalls["tc-1"].status).toBe("interrupted");

    dispatchServerMessage("s1", { type: "event", seq: 2, payload: { type: "tool_execution_start", toolCallId: "tc-2", toolName: "geo_view", args: { asset: "a30" } } } as never);
    dispatchServerMessage("s1", { type: "session_state", state: { status: "reclaimed", pendingUiCount: 0 } });
    expect(useChatStore.getState().toolCalls["tc-2"].status).toBe("interrupted");
  });
});

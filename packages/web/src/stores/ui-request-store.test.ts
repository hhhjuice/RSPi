import type { InteractiveUiRequest, WireUiRequest } from "@rspi/protocol";
import { beforeEach, describe, expect, test } from "vitest";
import { isPlanConfirmation, useUiRequestStore } from "./ui-request-store.js";

const confirmReq = (id: string, title = id, message = id): InteractiveUiRequest =>
  ({ type: "extension_ui_request", id, method: "confirm", title, message });

describe("useUiRequestStore", () => {
  beforeEach(() => { useUiRequestStore.getState().resetSessionState(); });

  test("顺序入队、非阻断、重连去重、解锁与弹窗顺延", () => {
    const store = useUiRequestStore.getState();
    const u1 = confirmReq("u1", "允许执行 bash？", "ls -la");
    const u2: InteractiveUiRequest = { type: "extension_ui_request", id: "u2", method: "input", title: "输入区域名称" };

    store.receiveRequest(u1);
    expect(useUiRequestStore.getState()).toMatchObject({ pendingDialogs: [u1], activeModalId: null });
    store.openModal("u1");
    expect(useUiRequestStore.getState().activeModalId).toBe("u1");
    store.dismissModal();
    expect(useUiRequestStore.getState().activeModalId).toBeNull();

    // 重连重发 u1：去重、不遮屏、且清除旧提交锁
    store.setSubmitting("u1", true);
    store.receiveRequest(u1);
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);
    expect(useUiRequestStore.getState().submittingIds.u1).toBeUndefined();

    store.receiveRequest(u2);
    store.openModal("u2");
    store.setSubmitting("u2", true);
    store.resolveRequest("u2");
    expect(useUiRequestStore.getState()).toMatchObject({ pendingDialogs: [u1], activeModalId: "u1", submittingIds: {} });

    store.resolveRequest("u1");
    expect(useUiRequestStore.getState()).toMatchObject({ pendingDialogs: [], activeModalId: null });

    store.receiveRequest(u1);
    store.setSubmitting("u1", true);
    store.clearPendingDialogs();
    expect(useUiRequestStore.getState()).toMatchObject({ pendingDialogs: [], activeModalId: null, submittingIds: {} });
  });

  test("处理 notify / setStatus / setWidget / set_editor_text 且不污染 pendingDialogs", () => {
    const store = useUiRequestStore.getState();
    const events: WireUiRequest[] = [
      { type: "extension_ui_request", id: "n1", method: "notify", message: "上传完成", notifyType: "info" },
      { type: "extension_ui_request", id: "s1", method: "setStatus", statusKey: "mode", statusText: "/plan 只读" },
      { type: "extension_ui_request", id: "w1", method: "setWidget", widgetKey: "progress", widgetLines: ["步骤 1/3"], widgetPlacement: "aboveEditor" },
      { type: "extension_ui_request", id: "e1", method: "set_editor_text", text: "/plan " },
    ];
    for (const r of events) store.receiveRequest(r);
    expect(useUiRequestStore.getState()).toMatchObject({
      pendingDialogs: [], statuses: { mode: "/plan 只读" },
      widgets: { progress: { lines: ["步骤 1/3"], placement: "aboveEditor" } },
      editorPrefill: { text: "/plan " },
    });
    expect(useUiRequestStore.getState().notifications[0]).toMatchObject({ message: "上传完成", level: "info" });

    store.receiveRequest({ type: "extension_ui_request", id: "s2", method: "setStatus", statusKey: "mode" });
    store.receiveRequest({ type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "progress" });
    store.consumeEditorPrefill();
    expect(useUiRequestStore.getState()).toMatchObject({ statuses: {}, widgets: {}, editorPrefill: null });
  });

  test("isPlanConfirmation 精确区分计划确认与其他交互", () => {
    expect(isPlanConfirmation({ type: "extension_ui_request", id: "p1", method: "select", title: "确认执行方案 (20261126-flood)", options: ["执行", "修改", "取消"] })).toBe(true);
    expect(isPlanConfirmation({ type: "extension_ui_request", id: "p2", method: "select", title: "Task t-99 confirmation", options: ["Proceed", "Revise"] }, ["t-99"])).toBe(true);
    expect(isPlanConfirmation({ type: "extension_ui_request", id: "g1", method: "select", title: "选择波段组合", options: ["真彩色 (4-3-2)", "假彩色 (8-4-3)"] })).toBe(false);
    expect(isPlanConfirmation(confirmReq("c1", "执行计划？", "确认"))).toBe(false);
  });
});

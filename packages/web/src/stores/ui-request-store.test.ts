import type { InteractiveUiRequest, WireUiRequest } from "@rspi/protocol";
import { beforeEach, describe, expect, test } from "vitest";
import { isPlanConfirmation, useUiRequestStore } from "./ui-request-store.js";

describe("useUiRequestStore", () => {
  beforeEach(() => {
    useUiRequestStore.getState().resetSessionState();
  });

  test("按顺序入队挂起请求且默认非阻断，支持重连去重与显式放大查看", () => {
    const store = useUiRequestStore.getState();
    const first: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "u1",
      method: "confirm",
      title: "允许执行 bash？",
      message: "ls -la",
    };
    const second: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "u2",
      method: "input",
      title: "输入区域名称",
    };

    store.receiveRequest(first);
    expect(useUiRequestStore.getState().pendingDialogs).toEqual([first]);
    expect(useUiRequestStore.getState().activeModalId).toBeNull();

    store.openModal("u1");
    expect(useUiRequestStore.getState().activeModalId).toBe("u1");

    store.dismissModal();
    expect(useUiRequestStore.getState().activeModalId).toBeNull();
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);

    // 断线重连后服务端再次推送同一 u1，应去重且不强行遮屏
    store.receiveRequest(first);
    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);
    expect(useUiRequestStore.getState().activeModalId).toBeNull();

    store.receiveRequest(second);
    expect(useUiRequestStore.getState().pendingDialogs.map((d) => d.id)).toEqual(["u1", "u2"]);
  });

  test("resolveRequest 立即移除对应请求、清除提交锁并顺延已打开的弹窗", () => {
    const store = useUiRequestStore.getState();
    store.receiveRequest({
      type: "extension_ui_request",
      id: "u1",
      method: "confirm",
      title: "审批 1",
      message: "cmd 1",
    });
    store.receiveRequest({
      type: "extension_ui_request",
      id: "u2",
      method: "confirm",
      title: "审批 2",
      message: "cmd 2",
    });
    store.openModal("u2");
    store.setSubmitting("u2", true);
    expect(useUiRequestStore.getState().submittingIds.u2).toBe(true);

    store.resolveRequest("u2");
    let state = useUiRequestStore.getState();
    expect(state.pendingDialogs.map((d) => d.id)).toEqual(["u1"]);
    expect(state.submittingIds.u2).toBeUndefined();
    expect(state.activeModalId).toBe("u1");

    store.resolveRequest("u1");
    state = useUiRequestStore.getState();
    expect(state.pendingDialogs).toEqual([]);
    expect(state.activeModalId).toBeNull();
  });

  test("处理 notify / setStatus / setWidget / set_editor_text 且不污染 pendingDialogs", () => {
    const store = useUiRequestStore.getState();
    const events: WireUiRequest[] = [
      { type: "extension_ui_request", id: "n1", method: "notify", message: "上传完成", notifyType: "info" },
      { type: "extension_ui_request", id: "s1", method: "setStatus", statusKey: "mode", statusText: "/plan 只读" },
      { type: "extension_ui_request", id: "w1", method: "setWidget", widgetKey: "progress", widgetLines: ["步骤 1/3"], widgetPlacement: "aboveEditor" },
      { type: "extension_ui_request", id: "e1", method: "set_editor_text", text: "/plan " },
    ];
    for (const req of events) store.receiveRequest(req);

    let state = useUiRequestStore.getState();
    expect(state.pendingDialogs).toEqual([]);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({ message: "上传完成", level: "info" });
    expect(state.statuses.mode).toBe("/plan 只读");
    expect(state.widgets.progress).toEqual({ lines: ["步骤 1/3"], placement: "aboveEditor" });
    expect(state.editorPrefill?.text).toBe("/plan ");

    // undefined statusText 与 widgetLines 清除对应键
    store.receiveRequest({ type: "extension_ui_request", id: "s2", method: "setStatus", statusKey: "mode" });
    store.receiveRequest({ type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "progress" });
    store.consumeEditorPrefill();
    state = useUiRequestStore.getState();
    expect(state.statuses.mode).toBeUndefined();
    expect(state.widgets.progress).toBeUndefined();
    expect(state.editorPrefill).toBeNull();
  });

  test("isPlanConfirmation 精确区分计划确认与其他交互", () => {
    const planSelectByOptions: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "p1",
      method: "select",
      title: "确认执行方案 (20261126-flood)",
      options: ["执行", "修改", "取消"],
    };
    const planSelectByTaskId: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "p2",
      method: "select",
      title: "Task t-99 confirmation",
      options: ["Proceed", "Revise"],
    };
    const genericSelect: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "g1",
      method: "select",
      title: "选择波段组合",
      options: ["真彩色 (4-3-2)", "假彩色 (8-4-3)"],
    };
    const confirmReq: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "c1",
      method: "confirm",
      title: "执行计划？",
      message: "确认",
    };

    expect(isPlanConfirmation(planSelectByOptions)).toBe(true);
    expect(isPlanConfirmation(planSelectByTaskId, ["t-99"])).toBe(true);
    expect(isPlanConfirmation(genericSelect)).toBe(false);
    expect(isPlanConfirmation(confirmReq)).toBe(false);
  });

  test("重连重发同 id 清除提交锁，clearPendingDialogs 清理所有幽灵挂起项", () => {
    const store = useUiRequestStore.getState();
    const req: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "u-lock",
      method: "confirm",
      title: "允许？",
      message: "echo 1",
    };
    store.receiveRequest(req);
    store.setSubmitting("u-lock", true);
    expect(useUiRequestStore.getState().submittingIds["u-lock"]).toBe(true);

    // 断线重连重放同 id 时应解除旧提交锁允许再次操作
    store.receiveRequest(req);
    expect(useUiRequestStore.getState().submittingIds["u-lock"]).toBeUndefined();

    store.setSubmitting("u-lock", true);
    store.clearPendingDialogs();
    expect(useUiRequestStore.getState().pendingDialogs).toEqual([]);
    expect(useUiRequestStore.getState().activeModalId).toBeNull();
    expect(useUiRequestStore.getState().submittingIds).toEqual({});
  });
});

import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { InlineUiRequestList } from "./inline-ui-request.js";
import { UiRequestModal } from "./ui-request-modal.js";

const receive = (req: InteractiveUiRequest) => useUiRequestStore.getState().receiveRequest(req);
const renderBoth = (onRespond: (r: RpcExtensionUIResponse) => boolean) =>
  render(<><InlineUiRequestList onRespond={onRespond} /><UiRequestModal onRespond={onRespond} /></>);

describe("non-blocking approval & plan confirmation cards", () => {
  beforeEach(() => {
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
  });

  test.each(["task-a-long", "task-a、task-b", ""])("计划标题没有唯一关联时仅展示选项 %s", async (ref) => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);
    for (const id of ["task-a", "task-b"]) {
      usePlanStore.getState().setTaskDetail({ taskId: id, goal: `计划摘要 ${id}`, status: "draft", manifest: null, plan: { taskId: id, goal: `计划摘要 ${id}`, status: "draft", inputs: [], steps: [], revisions: [] } });
    }
    usePlanStore.getState().setActiveTask("task-a");
    receive({ type: "extension_ui_request", id: "cp", method: "select", title: `确认执行计划 ${ref}`.trim(), options: ["执行", "取消"] });
    renderBoth(onRespond);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryAllByText(/计划摘要/)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "cp", value: "执行" });
  });

  test("内联审批支持允许/拒绝/防重复提交、放大弹窗无后端文案且 ui_resolved 同步清除", async () => {
    const user = userEvent.setup();
    const responses: RpcExtensionUIResponse[] = [];
    const onRespond = vi.fn((r: RpcExtensionUIResponse) => { responses.push(r); useUiRequestStore.getState().setSubmitting(r.id, true); return true; });

    receive({ type: "extension_ui_request", id: "b1", method: "confirm", title: "允许执行 bash？", message: "rm -rf outputs/tmp" });
    renderBoth(onRespond);
    expect(screen.queryByRole("dialog")).toBeNull();
    const allow = within(screen.getByTestId("inline-ui-requests")).getByRole("button", { name: /允许/ });
    await user.click(allow);
    expect(responses).toEqual([{ type: "extension_ui_response", id: "b1", confirmed: true }]);
    expect(allow).toBeDisabled();

    act(() => {
      useUiRequestStore.getState().resolveRequest("b1");
      receive({ type: "extension_ui_request", id: "w2", method: "confirm", title: "允许写入？", message: "outputs/t1/notes.txt" });
    });
    await user.click(screen.getByRole("button", { name: "放大查看" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByText(/断线重连后会自动恢复/)).toBeNull();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /拒绝/ }));
    expect(responses.at(-1)).toEqual({ type: "extension_ui_response", id: "w2", confirmed: false });

    act(() => useUiRequestStore.getState().resolveRequest("w2"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("允许写入？")).toBeNull();
  });

  test("计划确认关联 planStore 展示步骤，普通 select 支持取消", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);
    const draftPlan: Plan = {
      taskId: "20261126-flood", goal: "提取洪水淹没范围", status: "draft", inputs: ["a1"], revisions: [],
      steps: [
        { id: "s1", title: "调用洪水分割", executor: "rs-analyst", dependsOn: [], status: "pending" },
        { id: "s2", title: "叠加矢量核验", executor: "main", dependsOn: ["s1"], status: "pending" },
      ],
    };
    usePlanStore.getState().applyEntry({ type: "custom", customType: "rspi-plan", id: "ep1", parentId: null, timestamp: "2026-11-26T12:00:00Z", data: draftPlan });
    receive({ type: "extension_ui_request", id: "p1", method: "select", title: "确认执行计划 20261126-flood", options: ["执行", "修改", "取消"] });
    render(<InlineUiRequestList onRespond={onRespond} />);
    expect(screen.getByText("提取洪水淹没范围")).toBeInTheDocument();
    expect(screen.getByText("调用洪水分割")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "p1", value: "执行" });

    act(() => {
      useUiRequestStore.getState().resolveRequest("p1");
      receive({ type: "extension_ui_request", id: "sel-1", method: "select", title: "选择重采样方法", options: ["nearest", "bilinear"] });
    });
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(onRespond).toHaveBeenLastCalledWith({ type: "extension_ui_response", id: "sel-1", cancelled: true });
  });

  test("input/editor 支持提交与取消，且 Inline 与 Modal 双向同步草稿并在多弹窗切换间互不串扰", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);
    receive({ type: "extension_ui_request", id: "req-in", method: "input", title: "输入参数名", placeholder: "请输入参数" });
    receive({ type: "extension_ui_request", id: "req-ed", method: "editor", title: "编辑脚本", prefill: "a" });
    renderBoth(onRespond);

    await user.type(screen.getByPlaceholderText("请输入参数"), "band_nir");
    expect(useUiRequestStore.getState().draftValues["req-in"]).toBe("band_nir");

    await user.click(screen.getAllByRole("button", { name: "放大查看" })[0]);
    const modalIn = within(screen.getByRole("dialog")).getByPlaceholderText("请输入参数");
    expect(modalIn).toHaveValue("band_nir");
    await user.type(modalIn, "_v2");
    act(() => useUiRequestStore.getState().dismissModal());
    expect(screen.getByPlaceholderText("请输入参数")).toHaveValue("band_nir_v2");

    const inlineTa = screen.getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")!;
    await user.type(inlineTa, "1");
    await user.click(screen.getAllByRole("button", { name: "放大查看" })[1]);
    expect(within(screen.getByRole("dialog")).getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")).toHaveValue("a1");

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "上一项" }));
    expect(within(screen.getByRole("dialog")).getByPlaceholderText("请输入参数")).toHaveValue("band_nir_v2");
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "提交" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "req-in", value: "band_nir_v2" });

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "下一项" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(onRespond).toHaveBeenLastCalledWith({ type: "extension_ui_response", id: "req-ed", cancelled: true });
  });
});

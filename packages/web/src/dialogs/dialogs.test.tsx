import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { InlineUiRequestList } from "./inline-ui-request.js";
import { UiRequestModal } from "./ui-request-modal.js";

describe("approval & plan confirmation dialogs", () => {
  beforeEach(() => {
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
  });

  test.each(["task-a-long", "task-a、task-b", ""])("计划标题没有唯一关联时仅展示选项 %s", async (reference) => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);
    for (const taskId of ["task-a", "task-b"]) {
      usePlanStore.getState().setTaskDetail({
        taskId,
        goal: `计划摘要 ${taskId}`,
        status: "draft",
        manifest: null,
        plan: { taskId, goal: `计划摘要 ${taskId}`, status: "draft", inputs: [], steps: [], revisions: [] },
      });
    }
    usePlanStore.getState().setActiveTask("task-a");
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "confirm-plan",
      method: "select",
      title: `确认执行计划 ${reference}`.trim(),
      options: ["执行", "取消"],
    });
    render(<><InlineUiRequestList onRespond={onRespond} /><UiRequestModal onRespond={onRespond} /></>);
    expect(screen.queryAllByText(/计划摘要/)).toEqual([]);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "执行" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "confirm-plan", value: "执行" });
  });

  test("权限审批 confirm 同时呈现内联卡片与弹窗，允许/拒绝发送对应回复并防止重复提交", async () => {
    const user = userEvent.setup();
    const responses: RpcExtensionUIResponse[] = [];
    const onRespond = vi.fn((resp: RpcExtensionUIResponse) => {
      responses.push(resp);
      useUiRequestStore.getState().setSubmitting(resp.id, true);
      return true;
    });

    const req: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "bash-1",
      method: "confirm",
      title: "允许执行 bash 命令？",
      message: "rm -rf outputs/tmp && echo done",
    };
    useUiRequestStore.getState().receiveRequest(req);

    render(
      <>
        <InlineUiRequestList onRespond={onRespond} />
        <UiRequestModal onRespond={onRespond} />
      </>,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("允许执行 bash 命令？")).toBeInTheDocument();
    expect(within(dialog).getByText(/rm -rf outputs\/tmp/)).toBeInTheDocument();

    const allowBtn = within(dialog).getByRole("button", { name: /允许/ });
    await user.click(allowBtn);
    expect(responses).toEqual([
      { type: "extension_ui_response", id: "bash-1", confirmed: true },
    ]);
    expect(allowBtn).toBeDisabled();

    // 另一请求点击拒绝
    act(() => {
      useUiRequestStore.getState().resolveRequest("bash-1");
      useUiRequestStore.getState().receiveRequest({
        ...req,
        id: "write-2",
        title: "允许写入文件？",
      });
    });
    const dialog2 = screen.getByRole("dialog");
    await user.click(within(dialog2).getByRole("button", { name: /拒绝/ }));
    expect(responses.at(-1)).toEqual({
      type: "extension_ui_response",
      id: "write-2",
      confirmed: false,
    });
  });

  test("计划确认 select 关联 planStore 展示目标与步骤清单，点击选项发送对应 value", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);

    const draftPlan: Plan = {
      taskId: "20261126-flood",
      goal: "提取研究区洪水淹没范围并核验",
      status: "draft",
      inputs: ["a1"],
      steps: [
        { id: "s1", title: "调用 prithvi 洪水分割", executor: "rs-analyst", dependsOn: [], status: "pending" },
        { id: "s2", title: "叠加矢量核验", executor: "main", dependsOn: ["s1"], status: "pending" },
      ],
      revisions: [],
    };
    usePlanStore.getState().applyEntry({
      type: "custom",
      customType: "rspi-plan",
      id: "ep1",
      parentId: null,
      timestamp: "2026-11-26T12:00:00Z",
      data: draftPlan,
    });

    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "plan-confirm-1",
      method: "select",
      title: "确认执行计划 20261126-flood",
      options: ["执行", "修改", "取消"],
    });

    render(
      <>
        <InlineUiRequestList onRespond={onRespond} />
        <UiRequestModal onRespond={onRespond} />
      </>,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("提取研究区洪水淹没范围并核验")).toBeInTheDocument();
    expect(within(dialog).getByText("调用 prithvi 洪水分割")).toBeInTheDocument();
    expect(within(dialog).getByText("叠加矢量核验")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "执行" }));
    expect(onRespond).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "plan-confirm-1",
      value: "执行",
    });
  });

  test("input / editor 交互支持提交输入值与取消操作", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);

    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "inp-1",
      method: "input",
      title: "填写输出文件名",
      placeholder: "report.md",
    });

    render(<UiRequestModal onRespond={onRespond} />);
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByPlaceholderText("report.md"), "flood-v2.md");
    await user.click(within(dialog).getByRole("button", { name: /提交/ }));
    expect(onRespond).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "inp-1",
      value: "flood-v2.md",
    });

    act(() => {
      useUiRequestStore.getState().resolveRequest("inp-1");
      useUiRequestStore.getState().receiveRequest({
        type: "extension_ui_request",
        id: "ed-1",
        method: "editor",
        title: "补充修订说明",
        prefill: "初版修订",
      });
    });
    const dialog2 = screen.getByRole("dialog");
    await user.click(within(dialog2).getByRole("button", { name: /取消/ }));
    expect(onRespond).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "ed-1",
      cancelled: true,
    });
  });

  test("暂退弹窗不取消审批，重连重发自动重弹，ui_resolved 同步清除弹窗与内联卡片", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);

    const req: InteractiveUiRequest = {
      type: "extension_ui_request",
      id: "keep-1",
      method: "confirm",
      title: "写入工作区文件",
      message: "outputs/t1/notes.txt",
    };
    useUiRequestStore.getState().receiveRequest(req);

    render(
      <>
        <InlineUiRequestList onRespond={onRespond} />
        <UiRequestModal onRespond={onRespond} />
      </>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /查看对话/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onRespond).not.toHaveBeenCalled();
    // 内联卡片依然存在
    expect(screen.getByText("写入工作区文件")).toBeInTheDocument();

    // 模拟断线重连后服务端再次下发挂起审批 -> 弹窗重新弹出
    act(() => {
      useUiRequestStore.getState().receiveRequest(req);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // 模拟另一标签页答复后广播 ui_resolved -> 弹窗与内联卡片均同步消失
    act(() => {
      useUiRequestStore.getState().resolveRequest("keep-1");
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("写入工作区文件")).not.toBeInTheDocument();
  });
});

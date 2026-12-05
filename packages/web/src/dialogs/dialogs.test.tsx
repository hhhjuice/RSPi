import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { InlineUiRequestList } from "./inline-ui-request.js";
import { UiRequestModal } from "./ui-request-modal.js";

describe("non-blocking approval & plan confirmation cards", () => {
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
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryAllByText(/计划摘要/)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "执行" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "confirm-plan", value: "执行" });
  });

  test("权限审批默认以内联操作卡呈现，允许/拒绝发送对应回复并防止重复提交", async () => {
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

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const container = screen.getByTestId("inline-ui-requests");
    expect(within(container).getByText("允许执行 bash 命令？")).toBeInTheDocument();
    expect(within(container).getByText(/rm -rf outputs\/tmp/)).toBeInTheDocument();

    const allowBtn = within(container).getByRole("button", { name: /允许/ });
    await user.click(allowBtn);
    expect(responses).toEqual([
      { type: "extension_ui_response", id: "bash-1", confirmed: true },
    ]);
    expect(allowBtn).toBeDisabled();

    act(() => {
      useUiRequestStore.getState().resolveRequest("bash-1");
      useUiRequestStore.getState().receiveRequest({
        ...req,
        id: "write-2",
        title: "允许写入文件？",
      });
    });
    await user.click(screen.getByRole("button", { name: /拒绝/ }));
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

    render(<InlineUiRequestList onRespond={onRespond} />);

    expect(screen.getByText("提取研究区洪水淹没范围并核验")).toBeInTheDocument();
    expect(screen.getByText("调用 prithvi 洪水分割")).toBeInTheDocument();
    expect(screen.getByText("叠加矢量核验")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "执行" }));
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

    render(<InlineUiRequestList onRespond={onRespond} />);
    await user.type(screen.getByPlaceholderText("report.md"), "flood-v2.md");
    await user.click(screen.getByRole("button", { name: /提交/ }));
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
    await user.click(screen.getByRole("button", { name: /取消/ }));
    expect(onRespond).toHaveBeenCalledWith({
      type: "extension_ui_response",
      id: "ed-1",
      cancelled: true,
    });
  });

  test("点击放大查看可打开弹窗且不含后端挂起机制说明，ui_resolved 同步清除弹窗与内联卡片", async () => {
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

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "放大查看" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByText(/断线重连后会自动恢复/)).not.toBeInTheDocument();

    act(() => {
      useUiRequestStore.getState().resolveRequest("keep-1");
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("写入工作区文件")).not.toBeInTheDocument();
  });

  test("Inline 与 Modal 对话框双向同步 input 和 editor 草稿，并保留未提交的更改", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);

    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "req-input",
      method: "input",
      title: "输入参数名",
      placeholder: "请输入参数",
    });
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "req-editor",
      method: "editor",
      title: "编辑脚本",
    });

    render(<><InlineUiRequestList onRespond={onRespond} /><UiRequestModal onRespond={onRespond} /></>);

    const inlineInput = screen.getByPlaceholderText("请输入参数");
    await user.type(inlineInput, "band_nir");
    expect(useUiRequestStore.getState().draftValues["req-input"]).toBe("band_nir");

    // 放大到弹窗：应保留内联阶段输入的内容，在弹窗修改后关闭再回到内联仍同步
    await user.click(screen.getAllByRole("button", { name: "放大查看" })[0]);
    const modal = screen.getByRole("dialog");
    const modalInput = within(modal).getByPlaceholderText("请输入参数");
    expect(modalInput).toHaveValue("band_nir");
    await user.type(modalInput, "_v2");

    act(() => {
      useUiRequestStore.getState().dismissModal();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("请输入参数")).toHaveValue("band_nir_v2");

    // 验证 editor 请求草稿同步与多弹窗切换隔离
    const inlineEditor = screen.getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")!;
    await user.type(inlineEditor, "print(1)");
    await user.click(screen.getAllByRole("button", { name: "放大查看" })[1]);

    const editorModal = screen.getByRole("dialog");
    const modalEditor = within(editorModal).getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")!;
    expect(modalEditor).toHaveValue("print(1)");

    // 点击 上一项/下一项 在多个待处理弹窗间切换，各草稿互不串扰
    await user.click(within(editorModal).getByRole("button", { name: "上一项" }));
    expect(within(screen.getByRole("dialog")).getByPlaceholderText("请输入参数")).toHaveValue("band_nir_v2");

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "下一项" }));
    const returnedTextarea = within(screen.getByRole("dialog")).getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA")!;
    expect(returnedTextarea).toHaveValue("print(1)");
  });

  test("select 对话框支持选择与取消并清理自身草稿", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn(() => true);
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "sel-1",
      method: "select",
      title: "选择重采样方法",
      options: ["nearest", "bilinear"],
    });

    render(<InlineUiRequestList onRespond={onRespond} />);
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(onRespond).toHaveBeenCalledWith({ type: "extension_ui_response", id: "sel-1", cancelled: true });
  });
});

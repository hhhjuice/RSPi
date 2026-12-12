import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useChatStore } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { App } from "./app.js";

const nowIso = () => new Date().toISOString();

describe("App Apple-style resizable workbench", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.getState().dispose(); useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState(); usePlanStore.getState().reset();
    useMapStore.getState().reset(); useLayoutStore.getState().reset();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  test("渲染三栏可调布局、4 个业务 Tab、偏好设置弹窗、宽度拖拽/键盘与折叠展开", async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    useSessionStore.setState({
      projects: [{ id: "p1", name: "洪水监测", rootPath: "/data/flood" }], activeProjectId: "p1",
      sessions: [
        { id: "s1", projectId: "p1", name: "主分析会话", updatedAt: nowIso(), state: { status: "running", pendingUiCount: 0, model: { provider: "local-vllm", modelId: "qwen3-32b" }, contextUsage: { tokens: 4000, contextWindow: 32000, percent: 12.5 } } },
        { id: "s2", projectId: "p1", name: "后台批处理", updatedAt: nowIso(), state: { status: "running", pendingUiCount: 2 } },
      ],
      activeSessionId: "s1", connectionStatus: "connected", mcpSummary: { online: 1, total: 1, errorCount: 0 },
      sessionState: { status: "running", pendingUiCount: 0, model: { provider: "local-vllm", modelId: "qwen3-32b" }, contextUsage: { tokens: 4000, contextWindow: 32000, percent: 12.5 } },
    });

    render(<App autoBootstrap={false} />);
    expect(screen.getAllByText("主分析会话").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("后台批处理")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "待确认 2" })).toHaveTextContent("2");
    expect(screen.queryByRole("contentinfo")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /压缩上下文/ })).not.toBeInTheDocument();

    for (const label of ["地图", "计划", "文件", "报告"]) expect(screen.getByRole("tab", { name: new RegExp(label) })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /资产/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /设置/ })).not.toBeInTheDocument();
    expect(screen.getByText("qwen3-32b")).toBeInTheDocument();
    expect(screen.getByText("13%")).toBeInTheDocument();

    // 拖拽/键盘调节工作面板宽度与收起展开
    const handle = screen.getByRole("separator", { name: "调节右侧工作面板宽度" });
    const initial = useLayoutStore.getState().workspaceWidth;
    handle.focus();
    await user.keyboard("{ArrowLeft}");
    expect(useLayoutStore.getState().workspaceWidth).toBeGreaterThan(initial);
    await user.dblClick(handle);
    expect(useLayoutStore.getState().workspaceWidth).toBe(initial);
    await user.click(screen.getByRole("button", { name: "收起工作面板" }));
    expect(screen.queryByRole("tab", { name: /地图/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "展开工作面板" }));
    expect(screen.getByRole("tab", { name: /地图/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /偏好设置/ }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "外观" })).toHaveAttribute("aria-current", "page");
  });

  test("窗口变窄时按需显示抽屉，引用文件返回对话，恢复后保留桌面布局", async () => {
    const user = userEvent.setup();
    const resize = (width: number) => act(() => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    resize(1440);
    useLayoutStore.getState().setWorkspaceWidth(520);
    useSessionStore.setState({
      projects: [{ id: "p1", name: "湿地", rootPath: "/data" }], activeProjectId: "p1",
      activeSessionId: "s1", connectionStatus: "connected", sessionState: { status: "idle" },
    });
    render(<App autoBootstrap={false} />);
    resize(900);
    expect(screen.queryByRole("navigation", { name: "会话列表" })).toBeNull();
    expect(screen.getByRole("tab", { name: "地图" })).toBeVisible();
    const sidebarTrigger = screen.getByRole("button", { name: "展开侧边栏" });
    sidebarTrigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "项目与历史对话" })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(sidebarTrigger).toHaveFocus());

    resize(320);
    expect(screen.queryByRole("tab", { name: "地图" })).toBeNull();
    const workspaceTrigger = screen.getByRole("button", { name: "展开工作面板" });
    workspaceTrigger.focus();
    await user.keyboard("{Enter}{Escape}");
    await waitFor(() => expect(workspaceTrigger).toHaveFocus());
    act(() => useWorkspaceStore.getState().showMap());
    expect(screen.getByRole("dialog", { name: "工作面板" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "地图" })).toHaveAttribute("aria-selected", "true");
    act(() => useWorkspaceStore.getState().insertFile("inputs/test.tif"));
    expect(screen.queryByRole("dialog")).toBeNull();
    const input = screen.getByPlaceholderText("输入遥感分析指令");
    expect(input).toHaveValue('"inputs/test.tif"');
    expect(input).toHaveFocus();
    resize(1440);
    expect(screen.getAllByRole("separator")).toHaveLength(2);
    expect(useLayoutStore.getState()).toMatchObject({ sidebarCollapsed: false, workspaceCollapsed: false, workspaceWidth: 520 });
  });

  test("欢迎舞台抽屉切换、引用项目文件与首条发送失败后保留草稿与附件重试", async () => {
    const user = userEvent.setup();
    const selectSpy = vi.spyOn(useSessionStore.getState(), "selectSession").mockImplementation(async (sid) => { useSessionStore.setState({ activeSessionId: sid }); });
    const readSpy = vi.spyOn(restApi, "listDirectory").mockImplementation(async (_, path) => ({
      path, entries: path === "." ? [{ name: "inputs", path: "inputs", type: "directory" }] : [{ name: "场景 1.tif", path: "inputs/场景 1.tif", type: "file" }],
    }));

    useSessionStore.setState({
      projects: [{ id: "p1", name: "湿地监测", rootPath: "/data/wetland" }], activeProjectId: "p1",
      sessions: [{ id: "s1", projectId: "p1", name: "历史水体提取", updatedAt: nowIso(), state: { status: "idle" } }],
      activeSessionId: null,
    });
    const first = render(<App autoBootstrap={false} />);
    expect(screen.getByRole("heading", { name: "今天想分析哪片区域？" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "勘查项目影像" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /地图/ })).not.toBeInTheDocument();

    const input = screen.getByPlaceholderText(/输入遥感分析指令/i);
    await user.type(input, "对比");
    await user.click(screen.getByRole("button", { name: "引用文件与快捷命令" }));
    await user.click(screen.getByRole("button", { name: "引用项目文件" }));
    const refDialog = within(screen.getByRole("dialog", { name: "引用项目文件" }));
    expect(refDialog.queryByRole("tab", { name: "资产" })).not.toBeInTheDocument();
    await user.click(await refDialog.findByRole("button", { name: "inputs" }));
    await user.click(await refDialog.findByRole("button", { name: "引用" }));
    expect(readSpy).toHaveBeenCalledWith("p1", "inputs");
    expect(input).toHaveValue('对比 "inputs/场景 1.tif"');

    await user.click(screen.getByRole("button", { name: "项目与历史对话" }));
    const drawer = screen.getByRole("dialog");
    await user.click(within(drawer).getByRole("button", { name: "选择项目" }));
    expect(within(drawer).getByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(within(drawer).queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(within(drawer).getByRole("button", { name: "历史水体提取" }));
    expect(selectSpy).toHaveBeenCalledWith("s1");
    expect(screen.getByRole("tab", { name: /地图/ })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("输入遥感分析指令")).toHaveValue("");
    first.unmount();

    // 首次发送在会话创建后失败仍保留草稿和上传文件供重试
    let finishSend!: (ok: boolean) => void;
    const upload = vi.spyOn(restApi, "uploadFile").mockResolvedValue({ path: "inputs/scene.tif" });
    const send = vi.spyOn(useSessionStore.getState(), "sendPrompt")
      .mockImplementationOnce(() => { useSessionStore.setState({ activeSessionId: "s1", draftSessionId: "s1", connectionStatus: "connecting" }); return new Promise<boolean>((r) => { finishSend = r; }); })
      .mockResolvedValueOnce(true);
    useSessionStore.setState({ activeProjectId: "p1", activeSessionId: null });
    render(<App autoBootstrap={false} />);
    const draftInput = screen.getByPlaceholderText("输入遥感分析指令");
    await user.type(draftInput, "分析这张影像");
    await user.upload(screen.getByLabelText("上传文件到对话"), new File(["data"], "scene.tif"));
    expect(await screen.findByRole("button", { name: "移除文件 scene.tif" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByRole("tab", { name: "地图" })).toBeVisible();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    await act(async () => finishSend(false));
    expect(screen.getByPlaceholderText("输入遥感分析指令")).toHaveValue("分析这张影像");
    await user.click(screen.getByRole("button", { name: "发送" }));
    const payload = { text: "分析这张影像", files: ["inputs/scene.tif"] };
    expect(send.mock.calls).toEqual([[payload], [payload]]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(draftInput).toHaveValue("");
  });

  test("会话重命名/归档/删除确认、项目登记/移除确认与多次新建对话停留草稿态", async () => {
    const user = userEvent.setup();
    const renameSpy = vi.spyOn(useSessionStore.getState(), "renameSession").mockResolvedValue(true);
    const archiveSpy = vi.spyOn(useSessionStore.getState(), "archiveSession").mockResolvedValue(true);
    const deleteSpy = vi.spyOn(useSessionStore.getState(), "deleteSession").mockResolvedValue(true);
    const registerSpy = vi.spyOn(useSessionStore.getState(), "registerProject").mockResolvedValue({ id: "p2", name: "新项目", rootPath: "/data/new" });
    const removeSpy = vi.spyOn(useSessionStore.getState(), "removeProject").mockResolvedValue(undefined);
    const createSpy = vi.spyOn(useSessionStore.getState(), "createSession").mockResolvedValue(null);
    const sendSpy = vi.spyOn(useSessionStore.getState(), "sendPrompt").mockResolvedValue(true);

    useSessionStore.setState({
      projects: [{ id: "p1", name: "项目", rootPath: "/data/p1" }], activeProjectId: "p1",
      sessions: [
        { id: "s1", projectId: "p1", name: "主分析", updatedAt: nowIso(), state: { status: "idle" } },
        { id: "s-arch", projectId: "p1", name: "旧归档分析", archived: true, updatedAt: nowIso(), state: { status: "reclaimed" } },
      ],
      activeSessionId: "s1", connectionStatus: "connected", sessionState: { status: "idle", pendingUiCount: 0 },
    });
    render(<App autoBootstrap={false} />);

    // 会话操作
    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "归档对话" }));
    expect(archiveSpy).toHaveBeenCalledWith("s1", true);

    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "重命名" }));
    const renameInput = screen.getByLabelText("重命名对话");
    await user.clear(renameInput); await user.type(renameInput, "洪水提取复核{Enter}");
    expect(renameSpy).toHaveBeenCalledWith("s1", "洪水提取复核");

    await user.click(screen.getByRole("button", { name: /已归档/ }));
    await user.click(screen.getByRole("button", { name: "更多操作 旧归档分析" }));
    await user.click(screen.getByRole("menuitem", { name: "取消归档" }));
    expect(archiveSpy).toHaveBeenCalledWith("s-arch", false);

    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "删除对话" }));
    expect(deleteSpy).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
    expect(deleteSpy).toHaveBeenCalledWith("s1");

    // 项目登记、移除二次确认与工作态纯文本发送
    expect(screen.queryByRole("button", { name: "登记项目" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "选择项目" }));
    await user.click(screen.getByRole("menuitem", { name: "添加项目" }));
    const regDlg = screen.getByRole("dialog");
    await user.type(within(regDlg).getByLabelText("目录路径"), "/data/new");
    await user.type(within(regDlg).getByLabelText("名称"), "新项目");
    await user.click(within(regDlg).getByRole("button", { name: /确认登记/ }));
    expect(registerSpy).toHaveBeenCalledWith("/data/new", "新项目");

    await user.click(screen.getByRole("button", { name: "选择项目" }));
    await user.click(screen.getByRole("menuitem", { name: /移除当前项目/ }));
    expect(removeSpy).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /确认移除/ }));
    expect(removeSpy).toHaveBeenCalledWith("p1");

    await user.type(screen.getByPlaceholderText(/输入遥感分析指令/i), "分析影像{Enter}");
    expect(sendSpy).toHaveBeenLastCalledWith({ text: "分析影像" });

    // 多次新建对话保持草稿态不重复创建
    await user.click(screen.getByRole("button", { name: /新建对话/ }));
    expect(screen.getByRole("heading", { name: "今天想分析哪片区域？" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "项目与历史对话" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /新建对话/ }));
    expect(createSpy).not.toHaveBeenCalled();
    expect(useSessionStore.getState().activeSessionId).toBeNull();
  });

  test("已归档只读提示、非阻断内联审批/侧栏收起顶部审批入口与 401 口令页（无 Cookie 术语）", async () => {
    const user = userEvent.setup();
    const archiveSpy = vi.spyOn(useSessionStore.getState(), "archiveSession").mockResolvedValue(true);
    useSessionStore.setState({
      projects: [{ id: "p1", name: "项目", rootPath: "/data/p1" }], activeProjectId: "p1",
      sessions: [{ id: "s-arch", projectId: "p1", name: "已归档分析", archived: true, updatedAt: nowIso(), state: { status: "reclaimed" } }],
      activeSessionId: "s-arch",
    });
    const v1 = render(<App autoBootstrap={false} />);
    const main = within(screen.getByRole("main"));
    expect(main.getByText("此对话已归档，无法继续交互")).toBeVisible();
    expect(main.queryByPlaceholderText(/输入遥感分析指令/i)).not.toBeInTheDocument();
    await user.click(main.getByRole("button", { name: /取消归档/ }));
    expect(archiveSpy).toHaveBeenCalledWith("s-arch", false);
    v1.unmount();

    // 内联审批 + 放大查看 + 侧栏收起顶部查看待审批
    useLayoutStore.getState().setSidebarCollapsed(true);
    useSessionStore.setState({
      sessions: [{ id: "s1", projectId: "p1", name: "s1", updatedAt: nowIso(), state: { status: "running", pendingUiCount: 1 } }],
      activeSessionId: "s1", connectionStatus: "connected", sessionState: { status: "running", pendingUiCount: 1 },
    });
    const v2 = render(<App autoBootstrap={false} />);
    const chat = within(screen.getByRole("main"));
    expect(chat.queryByRole("button", { name: "查看待审批" })).not.toBeInTheDocument();
    expect(chat.getByRole("status")).toHaveTextContent("思考中");
    act(() => useChatStore.setState({
      items: [{ kind: "assistant", id: "a", timestamp: 1, isStreaming: false, blocks: [{ type: "toolCall", toolCallId: "t" }] }],
      toolCalls: { t: { id: "t", name: "geo_view", status: "running", args: {}, argsText: "" } },
    }));
    expect(chat.getByRole("status")).toHaveTextContent("执行中");
    act(() => useUiRequestStore.getState().receiveRequest({ type: "extension_ui_request", id: "appr-9", method: "confirm", title: "允许执行 bash？", message: "ls" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("允许执行 bash？")).toBeInTheDocument();
    expect(chat.getByRole("status")).toHaveTextContent("1 项待确认");
    await user.click(screen.getByRole("button", { name: "放大查看" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭弹窗" }));
    await user.click(chat.getByRole("button", { name: "查看待审批" }));
    expect(screen.getByRole("dialog", { name: "允许执行 bash？" })).toBeVisible();
    act(() => useUiRequestStore.getState().resolveRequest("appr-9"));
    expect(chat.queryByRole("button", { name: "查看待审批" })).not.toBeInTheDocument();
    expect(chat.getByRole("status")).toHaveTextContent("执行中");
    act(() => useSessionStore.setState({ sessionState: { status: "idle" } }));
    expect(chat.queryByRole("status")).toBeNull();
    v2.unmount();

    useSessionStore.setState({ authRequired: true, lastError: "需要有效 token" });
    render(<App autoBootstrap={false} />);
    expect(screen.getByText(/需要访问口令/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新验证" })).toBeInTheDocument();
    expect(screen.queryByText(/Cookie/i)).not.toBeInTheDocument();
  });
});

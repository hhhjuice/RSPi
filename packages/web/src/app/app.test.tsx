import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { App } from "./app.js";

describe("App Apple-style resizable workbench", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSessionStore.getState().dispose();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
    useMapStore.getState().reset();
    useLayoutStore.getState().reset();
  });

  test("渲染三栏可调布局、5 个工作面板 Tab、移除终端底栏并将模型与上下文融入输入区", async () => {
    const user = userEvent.setup();
    useSessionStore.setState({
      projects: [{ id: "p1", name: "洪水监测", rootPath: "/data/flood" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "主分析会话",
          updatedAt: new Date().toISOString(),
          state: {
            status: "running",
            pendingUiCount: 0,
            model: { provider: "h100", modelId: "qwen3-32b" },
            contextUsage: { tokens: 4000, contextWindow: 32000, percent: 12.5 },
          },
        },
        {
          id: "s2",
          projectId: "p1",
          name: "后台批处理",
          updatedAt: new Date().toISOString(),
          state: { status: "running", pendingUiCount: 2 },
        },
      ],
      activeSessionId: "s1",
      connectionStatus: "connected",
      sessionState: {
        status: "running",
        pendingUiCount: 0,
        model: { provider: "h100", modelId: "qwen3-32b" },
        contextUsage: { tokens: 4000, contextWindow: 32000, percent: 12.5 },
      },
      mcpSummary: { online: 1, total: 1, errorCount: 0 },
    });
    useAssetStore.getState().hydrateAssets([
      { assetId: "a1", kind: "raster", localPath: "data/scene.tif" },
    ]);

    render(<App autoBootstrap={false} />);

    // 左侧栏会话与待确认计数
    expect(screen.getAllByText("主分析会话").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("后台批处理")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "待确认 2" })).toHaveTextContent("2");

    // 不再有终端式底部状态栏或顶栏「压缩上下文」按钮
    expect(screen.queryByRole("contentinfo")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /压缩上下文/ })).not.toBeInTheDocument();

    // 右侧工作面板 5 个业务 Tab，设置收敛进左下角偏好设置弹窗
    for (const label of ["地图", "计划", "资产", "文件", "报告"]) {
      expect(screen.getByRole("tab", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.queryByRole("tab", { name: /设置/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /资产/ }));
    expect(screen.getByText("scene.tif")).toBeInTheDocument();

    // 输入区展示极简模型胶囊与上下文占比
    expect(screen.getByText("qwen3-32b")).toBeInTheDocument();
    expect(screen.getByText("13%")).toBeInTheDocument();

    // 点击左下角偏好设置打开弹窗
    await user.click(screen.getByRole("button", { name: /偏好设置/ }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("支持拖拽/键盘调节工作面板宽度与一键收起展开", async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    useSessionStore.setState({
      projects: [{ id: "p1", name: "测试", rootPath: "/data/test" }],
      activeProjectId: "p1",
    });

    render(<App autoBootstrap={false} />);

    const handle = screen.getByRole("separator", { name: "调节右侧工作面板宽度" });
    const initial = useLayoutStore.getState().workspaceWidth;
    handle.focus();
    await user.keyboard("{ArrowLeft}");
    expect(useLayoutStore.getState().workspaceWidth).toBeGreaterThan(initial);
    await user.dblClick(handle);
    expect(useLayoutStore.getState().workspaceWidth).toBe(initial);

    // 收起与重新展开工作面板
    await user.click(screen.getByRole("button", { name: "收起工作面板" }));
    expect(screen.queryByRole("tab", { name: /地图/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "展开工作面板" }));
    expect(screen.getByRole("tab", { name: /地图/ })).toBeInTheDocument();
  });

  test("支持会话重命名、归档与可折叠已归档分组、以及删除二次确认", async () => {
    const user = userEvent.setup();
    const renameSpy = vi.spyOn(useSessionStore.getState(), "renameSession").mockResolvedValue(true);
    const archiveSpy = vi.spyOn(useSessionStore.getState(), "archiveSession").mockResolvedValue(true);
    const deleteSpy = vi.spyOn(useSessionStore.getState(), "deleteSession").mockResolvedValue(true);

    useSessionStore.setState({
      projects: [{ id: "p1", name: "项目", rootPath: "/data/p1" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "主分析",
          updatedAt: new Date().toISOString(),
          state: { status: "idle" },
        },
        {
          id: "s-arch",
          projectId: "p1",
          name: "旧归档分析",
          archived: true,
          updatedAt: new Date().toISOString(),
          state: { status: "reclaimed" },
        },
      ],
      activeSessionId: "s1",
    });

    render(<App autoBootstrap={false} />);

    // 归档对话
    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "归档对话" }));
    expect(archiveSpy).toHaveBeenCalledWith("s1", true);

    // 重命名对话
    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "重命名" }));
    const renameInput = screen.getByLabelText("重命名对话");
    await user.clear(renameInput);
    await user.type(renameInput, "洪水提取复核{Enter}");
    expect(renameSpy).toHaveBeenCalledWith("s1", "洪水提取复核");

    // 展开已归档分组并恢复
    await user.click(screen.getByRole("button", { name: /已归档/ }));
    expect(screen.getByText("旧归档分析")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "更多操作 旧归档分析" }));
    await user.click(screen.getByRole("menuitem", { name: "取消归档" }));
    expect(archiveSpy).toHaveBeenCalledWith("s-arch", false);

    // 删除需二次确认
    await user.click(screen.getByRole("button", { name: "更多操作 主分析" }));
    await user.click(screen.getByRole("menuitem", { name: "删除对话" }));
    expect(deleteSpy).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "确认删除" }));
    expect(deleteSpy).toHaveBeenCalledWith("s1");

    renameSpy.mockRestore();
    archiveSpy.mockRestore();
    deleteSpy.mockRestore();
  });

  test("仅通过项目栏列表登记项目，多次点击新建对话切入草稿态而不重复创建会话", async () => {
    const user = userEvent.setup();
    const registerSpy = vi.spyOn(useSessionStore.getState(), "registerProject").mockResolvedValue({
      id: "p2",
      name: "新项目",
      rootPath: "/data/new",
    });
    const createSessionSpy = vi.spyOn(useSessionStore.getState(), "createSession").mockResolvedValue(null);

    useSessionStore.setState({
      projects: [{ id: "p1", name: "旧项目", rootPath: "/data/old" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "旧会话",
          updatedAt: new Date().toISOString(),
          state: { status: "idle" },
        },
      ],
      activeSessionId: "s1",
    });

    render(<App autoBootstrap={false} />);

    // 侧栏顶部不再存在独立的「登记项目」按钮，仅保留项目列表内的「添加项目」
    expect(screen.queryByRole("button", { name: "登记项目" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "选择项目" }));
    await user.click(screen.getByRole("menuitem", { name: "添加项目" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByLabelText("目录路径"), "/data/new");
    await user.type(within(dialog).getByLabelText("名称"), "新项目");
    await user.click(within(dialog).getByRole("button", { name: /确认登记/ }));
    expect(registerSpy).toHaveBeenCalledWith("/data/new", "新项目");

    const newChatBtn = screen.getByRole("button", { name: /新建对话/ });
    await user.click(newChatBtn);
    await user.click(newChatBtn);
    await user.click(newChatBtn);
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(useSessionStore.getState().activeSessionId).toBeNull();
    expect(screen.getByPlaceholderText(/输入遥感分析指令/i)).toBeEnabled();

    registerSpy.mockRestore();
    createSessionSpy.mockRestore();
  });

  test("查看已归档对话时隐藏输入区并展示只读提示条与取消归档按钮", async () => {
    const user = userEvent.setup();
    const archiveSpy = vi.spyOn(useSessionStore.getState(), "archiveSession").mockResolvedValue(true);

    useSessionStore.setState({
      projects: [{ id: "p1", name: "项目", rootPath: "/data/p1" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s-arch",
          projectId: "p1",
          name: "已归档分析",
          archived: true,
          updatedAt: new Date().toISOString(),
          state: { status: "reclaimed" },
        },
      ],
      activeSessionId: "s-arch",
    });

    render(<App autoBootstrap={false} />);

    const main = within(screen.getByRole("main"));
    expect(main.getByText("已归档")).toBeVisible();
    expect(main.getByText("此归档对话暂无消息")).toBeVisible();
    expect(main.getByText("此对话已归档，无法继续交互")).toBeVisible();
    expect(main.queryByPlaceholderText(/输入遥感分析指令/i)).not.toBeInTheDocument();
    expect(main.queryByRole("button", { name: "勘查项目影像" })).not.toBeInTheDocument();

    await user.click(main.getByRole("button", { name: /取消归档/ }));
    expect(archiveSpy).toHaveBeenCalledWith("s-arch", false);

    archiveSpy.mockRestore();
  });

  test("挂起审批以非阻断内联卡呈现在对话流底部，点击放大查看按需打开弹窗", async () => {
    const user = userEvent.setup();
    useSessionStore.setState({
      projects: [{ id: "p1", name: "测试", rootPath: "/tmp/p1" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "s1",
          updatedAt: new Date().toISOString(),
          state: { status: "running", pendingUiCount: 1 },
        },
      ],
      activeSessionId: "s1",
      connectionStatus: "connected",
      sessionState: { status: "running", pendingUiCount: 1 },
    });
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "appr-9",
      method: "confirm",
      title: "允许执行 bash？",
      message: "ls",
    });

    render(<App autoBootstrap={false} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("允许执行 bash？")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "放大查看" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("侧栏收起时仍可从聊天顶部打开待审批请求", async () => {
    const user = userEvent.setup();
    useLayoutStore.getState().setSidebarCollapsed(true);
    useSessionStore.setState({ activeSessionId: "s1", connectionStatus: "connected" });
    render(<App autoBootstrap={false} />);

    const chat = within(screen.getByRole("main"));
    expect(chat.queryByRole("button", { name: "查看待审批" })).not.toBeInTheDocument();
    act(() => {
      useUiRequestStore.getState().receiveRequest({
        type: "extension_ui_request",
        id: "pending-approval",
        method: "confirm",
        title: "确认导出？",
        message: "导出分析报告",
      });
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(chat.getByRole("status")).toHaveTextContent("1 项待确认");
    await user.click(chat.getByRole("button", { name: "查看待审批" }));
    expect(screen.getByRole("dialog", { name: "确认导出？" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "关闭弹窗" }));
    expect(chat.getByRole("button", { name: "查看待审批" })).toBeVisible();

    act(() => useUiRequestStore.getState().resolveRequest("pending-approval"));
    expect(chat.queryByRole("button", { name: "查看待审批" })).not.toBeInTheDocument();
  });

  test("遇到 401 鉴权失败时展示简洁访问口令指引（无后端 Cookie 术语）", () => {
    useSessionStore.setState({ authRequired: true, lastError: "需要有效 token" });
    render(<App autoBootstrap={false} />);
    expect(screen.getByText(/需要访问口令/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新验证" })).toBeInTheDocument();
    expect(screen.queryByText(/Cookie/i)).not.toBeInTheDocument();
  });

  test("发送旧附件后保留期间新增和重新引用的附件", async () => {
    const user = userEvent.setup();
    let finishSend!: (ok: boolean) => void;
    const sendSpy = vi.spyOn(useSessionStore.getState(), "sendPrompt").mockImplementation(
      () => new Promise<boolean>((resolve) => { finishSend = resolve; }),
    );
    try {
      useSessionStore.setState({ activeProjectId: "p1", activeSessionId: "s1", connectionStatus: "dormant" });
      useAssetStore.getState().hydrateAssets([
        { assetId: "a1", kind: "raster" },
        { assetId: "a2", kind: "vector" },
      ]);
      render(<App autoBootstrap={false} />);
      await user.click(screen.getByRole("tab", { name: /资产/ }));
      const [firstAsset, secondAsset] = screen.getAllByRole("button", { name: "引用" });
      await user.click(firstAsset);
      await user.type(screen.getByRole("textbox"), "分析影像{Enter}");
      expect(sendSpy).toHaveBeenCalledWith({ text: "分析影像", attachments: ["a1"] });
      await user.click(screen.getByRole("button", { name: "移除引用 a1" }));
      await user.click(firstAsset);
      await user.click(secondAsset);
      await act(async () => finishSend(true));
      expect(screen.getByText("@a1")).toBeInTheDocument();
      expect(screen.getByText("@a2")).toBeInTheDocument();
    } finally {
      sendSpy.mockRestore();
    }
  });

  test("移除项目前需二次确认，且发送消息后清空已引用的 @assetId 附件", async () => {
    const user = userEvent.setup();
    const removeSpy = vi.spyOn(useSessionStore.getState(), "removeProject").mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(useSessionStore.getState(), "sendPrompt").mockResolvedValue(true);

    useSessionStore.setState({
      projects: [{ id: "p1", name: "遥感项目", rootPath: "/data/rs" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "主会话",
          updatedAt: new Date().toISOString(),
          state: { status: "idle", pendingUiCount: 0 },
        },
      ],
      activeSessionId: "s1",
      connectionStatus: "connected",
      sessionState: { status: "idle", pendingUiCount: 0 },
    });
    useAssetStore.getState().hydrateAssets([
      { assetId: "a1", kind: "raster", localPath: "data/scene.tif" },
    ]);

    render(<App autoBootstrap={false} />);

    await user.click(screen.getByRole("button", { name: "选择项目" }));
    await user.click(screen.getByRole("menuitem", { name: /移除当前项目/ }));
    expect(removeSpy).not.toHaveBeenCalled();
    const confirmDialog = screen.getByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: /确认移除/ }));
    expect(removeSpy).toHaveBeenCalledWith("p1");

    await user.click(screen.getByRole("tab", { name: /资产/ }));
    await user.click(screen.getByRole("button", { name: "引用" }));
    expect(screen.getByText("@a1")).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(/输入遥感分析指令/i);
    await user.type(textarea, "分析影像{Enter}");
    expect(sendSpy).toHaveBeenLastCalledWith({ text: "分析影像", attachments: ["a1"] });
    expect(screen.queryByText("@a1")).not.toBeInTheDocument();

    removeSpy.mockRestore();
    sendSpy.mockRestore();
  });
});

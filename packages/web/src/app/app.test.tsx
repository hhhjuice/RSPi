import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { App } from "./app.js";

describe("App three-column workbench", () => {
  beforeEach(() => {
    useSessionStore.getState().dispose();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
    useMapStore.getState().reset();
  });

  test("渲染三栏布局、6 个工作面板 Tab、底部状态栏与跨会话待审批徽章", async () => {
    const user = userEvent.setup();
    useSessionStore.setState({
      projects: [{ id: "p1", name: "洪水监测", rootPath: "/data/flood" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "主分析会话",
          updatedAt: "2026-11-26T12:00:00Z",
          state: {
            status: "running",
            pendingUiCount: 0,
            model: { provider: "h100", modelId: "qwen3-32b" },
            contextUsage: { tokens: 4000, contextWindow: 32000, percent: 12.5 },
            usage: {
              tokens: { input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, total: 4000 },
              cost: 0,
            },
          },
        },
        {
          id: "s2",
          projectId: "p1",
          name: "后台批处理",
          updatedAt: "2026-11-26T11:30:00Z",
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
        usage: {
          tokens: { input: 3000, output: 1000, cacheRead: 0, cacheWrite: 0, total: 4000 },
          cost: 0,
        },
      },
      mcpSummary: { online: 1, total: 1, errorCount: 0 },
    });
    useAssetStore.getState().hydrateAssets([
      { assetId: "a1", kind: "raster", localPath: "data/scene.tif" },
    ]);

    render(<App autoBootstrap={false} />);

    // 左侧栏项目、会话与跨会话待审批标识
    expect(screen.getAllByText("主分析会话").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("后台批处理")).toBeInTheDocument();
    expect(screen.getByText("待审批 2")).toBeInTheDocument();

    // 右侧工作面板 6 个 Tab 及切换
    for (const label of ["地图", "计划", "资产", "文件", "报告", "设置"]) {
      expect(screen.getByRole("tab", { name: new RegExp(label) })).toBeInTheDocument();
    }
    await user.click(screen.getByRole("tab", { name: /资产/ }));
    expect(screen.getByText("data/scene.tif")).toBeInTheDocument();

    // 底部状态栏
    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByText("h100/qwen3-32b")).toBeInTheDocument();
    expect(within(footer).getByText(/12\.5%/)).toBeInTheDocument();
    expect(within(footer).getByText(/累计 Token 4,000/)).toBeInTheDocument();
    expect(within(footer).getByText(/MCP 1\/1/)).toBeInTheDocument();
  });

  test("通过侧栏弹窗登记项目并点击新建会话触发对应动作", async () => {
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
      sessions: [],
    });

    render(<App autoBootstrap={false} />);

    await user.click(screen.getByRole("button", { name: /登记项目/ }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByPlaceholderText(/工作区目录绝对路径/), "/data/new");
    await user.type(within(dialog).getByPlaceholderText(/可选项目名称/), "新项目");
    await user.click(within(dialog).getByRole("button", { name: /确认登记/ }));
    expect(registerSpy).toHaveBeenCalledWith("/data/new", "新项目");

    await user.click(screen.getByRole("button", { name: /新建会话/ }));
    expect(createSessionSpy).toHaveBeenCalledTimes(1);

    registerSpy.mockRestore();
    createSessionSpy.mockRestore();
  });

  test("挂起审批暂退弹窗后在对话区顶部显示唤起横幅，点击可重新弹出弹窗", async () => {
    const user = userEvent.setup();
    useSessionStore.setState({
      projects: [{ id: "p1", name: "测试", rootPath: "/tmp/p1" }],
      activeProjectId: "p1",
      sessions: [
        {
          id: "s1",
          projectId: "p1",
          name: "s1",
          updatedAt: "2026-11-26T12:00:00Z",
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
    useUiRequestStore.getState().dismissModal();

    render(<App autoBootstrap={false} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const bannerBtn = screen.getByRole("button", { name: /打开审批弹窗/ });
    await user.click(bannerBtn);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("遇到 401 鉴权失败时展示 token 登录指引", () => {
    useSessionStore.setState({ authRequired: true, lastError: "需要有效 token" });
    render(<App autoBootstrap={false} />);
    expect(screen.getByText(/需要身份令牌/)).toBeInTheDocument();
    expect(screen.getByText(/\?token=/)).toBeInTheDocument();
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
        { assetId: "a1", kind: "raster" }, { assetId: "a2", kind: "vector" },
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
          updatedAt: "2026-11-26T12:00:00Z",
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

    // 点击移除项目图标先弹确认框，不直接调用 removeProject
    await user.click(screen.getByRole("button", { name: /移除当前项目/ }));
    expect(removeSpy).not.toHaveBeenCalled();
    const confirmDialog = screen.getByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: /确认移除/ }));
    expect(removeSpy).toHaveBeenCalledWith("p1");

    // 引用资产并发送后，@a1 芯片应清空，第二次发送不再携带 @a1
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

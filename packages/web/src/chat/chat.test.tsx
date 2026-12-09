import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useChatStore, type ToolCallState } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { Composer } from "./composer.js";
import { ModelPickerPopover } from "./model-picker-popover.js";
import { MessageList } from "./message-list.js";
import { registerToolCard, ToolCardHost } from "./tool-registry.js";

describe("tool card registry & DefaultToolCard", () => {
  const sampleToolCall: ToolCallState = {
    id: "tc1",
    name: "bash",
    args: { command: "gdalinfo scene.tif" },
    argsText: '{"command":"gdalinfo scene.tif"}',
    status: "done",
    partialResult: { content: [{ type: "text", text: "scanning..." }] },
    result: { content: [{ type: "text", text: "Size is 1024, 1024" }] },
    isError: false,
    durationMs: 120,
  };

  test("未注册工具回退到默认折叠卡片，展示友好中文动作名，点击展开展示参数与结果", async () => {
    const user = userEvent.setup();
    render(<ToolCardHost toolCall={sampleToolCall} />);

    expect(screen.getByText("执行本地命令")).toBeInTheDocument();
    expect(screen.getByText("120ms")).toBeInTheDocument();
    expect(screen.queryByText("Size is 1024, 1024")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /执行本地命令/i }));
    expect(screen.getByText(/"command": "gdalinfo scene\.tif"/)).toBeInTheDocument();
    expect(screen.getByText(/Size is 1024, 1024/)).toBeInTheDocument();
  });

  test("运行中工具卡片展开时显示流式 partialResult 输出", async () => {
    const user = userEvent.setup();
    render(
      <ToolCardHost
        toolCall={{
          ...sampleToolCall,
          status: "running",
          result: undefined,
          durationMs: undefined,
        }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /执行本地命令/i }));
    expect(screen.getByText("实时输出")).toBeInTheDocument();
    expect(screen.getByText(/scanning\.\.\./)).toBeInTheDocument();
  });

  test("支持精确工具名与正则注册专用渲染器，注销后恢复默认卡片", () => {
    const unregisterExact = registerToolCard("geo_view", ({ toolCall }) => (
      <div data-testid="custom-geo-view">专用视图卡片:{toolCall.id}</div>
    ));
    const unregisterMcp = registerToolCard(/^mcp__/, ({ toolCall }) => (
      <div data-testid="custom-mcp">MCP 卡片:{toolCall.name}</div>
    ));

    const { rerender } = render(
      <ToolCardHost toolCall={{ ...sampleToolCall, id: "gv1", name: "geo_view" }} />,
    );
    expect(screen.getByTestId("custom-geo-view")).toHaveTextContent("专用视图卡片:gv1");

    rerender(
      <ToolCardHost toolCall={{ ...sampleToolCall, id: "m1", name: "mcp__ers__flood" }} />,
    );
    expect(screen.getByTestId("custom-mcp")).toHaveTextContent("MCP 卡片:mcp__ers__flood");

    unregisterExact();
    unregisterMcp();

    rerender(<ToolCardHost toolCall={{ ...sampleToolCall, id: "gv1", name: "geo_view" }} />);
    expect(screen.queryByTestId("custom-geo-view")).not.toBeInTheDocument();
    expect(screen.getByText("生成影像视图")).toBeInTheDocument();
  });
});

describe("MessageList", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
  });

  test("渲染用户消息、流式助手文本、可折叠思考块、友好工具卡片与系统重试提示", async () => {
    const user = userEvent.setup();
    useChatStore.setState({
      items: [
        {
          id: "u1",
          kind: "user",
          timestamp: 1000,
          text: "分析 scene.tif 洪水范围",
          images: [],
        },
        {
          id: "a1",
          kind: "assistant",
          timestamp: 1001,
          isStreaming: true,
          blocks: [
            { type: "thinking", thinking: "先检查影像坐标系与有效率" },
            { type: "text", text: "正在调用本地勘查工具..." },
            { type: "toolCall", toolCallId: "tc-geo" },
          ],
        },
      ],
      toolCalls: {
        "tc-geo": {
          id: "tc-geo",
          name: "geo_inspect",
          args: { path: "data/scene.tif" },
          argsText: '{"path":"data/scene.tif"}',
          status: "running",
        },
      },
      retryNotice: "正在自动重试 (1/3)：429",
    });

    render(
      <MessageList>
        <div data-testid="inline-slot">内联审批区域</div>
      </MessageList>,
    );

    expect(screen.getByText("分析 scene.tif 洪水范围")).toBeInTheDocument();
    expect(screen.getByText("正在调用本地勘查工具...")).toBeInTheDocument();
    expect(screen.getByText("勘查影像元数据")).toBeInTheDocument();
    expect(screen.getByText("正在自动重试 (1/3)：429")).toBeInTheDocument();
    expect(screen.getByTestId("inline-slot")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText("先检查影像坐标系与有效率")).toBeInTheDocument();
  });

  test("思考块在流式推理时自动展开预览，进入正文后自动收起并支持手动展开完整内容", async () => {
    const user = userEvent.setup();
    useChatStore.setState({
      items: [
        {
          id: "a-think",
          kind: "assistant",
          timestamp: 1002,
          isStreaming: true,
          blocks: [{ type: "thinking", thinking: "第一步：读取投影信息\n\n\n\n第二步：核对波段" }],
        },
      ],
    });

    render(<MessageList />);

    // 流式思考中自动展开，且多余空行已压缩为双换行
    const preview = screen.getByText(/第一步：读取投影信息/);
    expect(preview).toBeVisible();
    expect(preview.textContent).toBe("第一步：读取投影信息\n\n第二步：核对波段");

    // 流式思考期间支持手动收起与重新展开（设置 userOpen === true）
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText(/第二步：核对波段/)).toBeVisible();

    // 消息仍在流式输出但进入后续正文块时，前序思考块立即重置用户状态并自动收起为单行摘要
    act(() => {
      useChatStore.setState({
        items: [
          {
            id: "a-think",
            kind: "assistant",
            timestamp: 1002,
            isStreaming: true,
            blocks: [
              { type: "thinking", thinking: "第一步：读取投影信息\n\n\n\n第二步：核对波段" },
              { type: "text", text: "影像为 EPSG:32650 投影。" },
            ],
          },
        ],
      });
    });

    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    expect(screen.getByText("影像为 EPSG:32650 投影。")).toBeInTheDocument();

    // 整条消息流式结束后保持收起，手动点击展开后可看到完整思考内容
    act(() => {
      useChatStore.setState({
        items: [
          {
            id: "a-think",
            kind: "assistant",
            timestamp: 1002,
            isStreaming: false,
            blocks: [
              { type: "thinking", thinking: "第一步：读取投影信息\n\n\n\n第二步：核对波段" },
              { type: "text", text: "影像为 EPSG:32650 投影。" },
            ],
          },
        ],
      });
    });

    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText(/第二步：核对波段/)).toBeVisible();
  });
});

describe("Composer & Slash Command Popover", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    useLayoutStore.getState().reset();
    vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
      models: [
        {
          provider: "h100",
          id: "qwen3-32b",
          name: "Qwen3 32B",
          reasoning: true,
          input: ["text", "image"],
          thinkingLevels: ["off", "low", "medium", "high"],
        },
        {
          provider: "h100",
          id: "qwen3-fast",
          name: "Qwen3 Fast",
          reasoning: false,
          input: ["text"],
          thinkingLevels: ["off"],
        },
      ],
      providers: [
        {
          id: "h100",
          name: "H100 节点",
          kind: "custom",
          hasApiKey: true,
          headerKeys: [],
          builtinModelCount: 0,
          customModels: [],
          totalModelCount: 2,
        },
      ],
      presets: [],
      defaultModel: { provider: "h100", modelId: "qwen3-32b" },
      defaultThinkingLevel: "medium",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("输入 / 向上弹出命令面板，支持模糊过滤、无参直达与 /compact 参数回填触发", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);
    const onCompact = vi.fn(async () => true);

    render(
      <Composer
        isRunning={false}
        disabled={false}
        onSend={onSend}
        onCompact={onCompact}
        onAbort={() => {}}
      />,
    );

    // 不再暴露 /todos 命令或底部 /plan 按钮
    expect(screen.queryByRole("button", { name: "/plan" })).not.toBeInTheDocument();

    const input = screen.getByRole("textbox");
    await user.type(input, "/");
    expect(screen.getByRole("listbox", { name: "快捷命令列表" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/compact/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/plan/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/todos/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/export/ })).not.toBeInTheDocument();

    // 按 Esc 关闭面板
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    // 模糊筛选 /plan 并回车直接执行
    await user.clear(input);
    await user.type(input, "/pl{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "/plan" });
    expect(input).toHaveValue("");

    // 输入 /co 选中 /compact 回填，补充保留说明后回车触发 onCompact 而非 onSend
    await user.type(input, "/co{Enter}");
    expect(input).toHaveValue("/compact ");
    expect(onCompact).not.toHaveBeenCalled();

    await user.type(input, "保留坐标系信息{Enter}");
    expect(onCompact).toHaveBeenCalledWith("保留坐标系信息");
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("");
  });

  test.each([
    { source: "edit", submitted: "正在发送", expected: "正在发送" },
    { source: "prefill", submitted: "正在发送", expected: "正在发送" },
    { source: "edit", submitted: "/pl", expected: "/plan" },
    { source: "prefill", submitted: "/pl", expected: "/plan" },
  ])("发送 $submitted 后保留等待期间的草稿 $source", async ({ source, submitted, expected }) => {
    const user = userEvent.setup();
    let finishSend!: (ok: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { finishSend = resolve; }));
    render(<Composer isRunning={false} isDormant disabled={false} onSend={onSend} onAbort={() => {}} />);
    const input = screen.getByRole("textbox");
    await user.type(input, `${submitted}{Enter}`);
    expect(onSend).toHaveBeenCalledWith({ text: expected });
    if (source === "edit") {
      await user.clear(input);
      await user.type(input, "后续草稿");
    } else {
      act(() =>
        useUiRequestStore.getState().receiveRequest({
          type: "extension_ui_request",
          method: "set_editor_text",
          id: "next",
          text: "后续草稿",
        }),
      );
    }
    await act(async () => finishSend(true));
    expect(input).toHaveValue("后续草稿");
  });

  test("快捷命令发送失败后保留待重试的命令", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => false);
    render(<Composer isRunning={false} disabled={false} onSend={onSend} onAbort={() => {}} />);
    const input = screen.getByRole("textbox");

    await user.type(input, "/pl{Enter}");

    expect(onSend).toHaveBeenCalledWith({ text: "/plan" });
    expect(input).toHaveValue("/plan");
  });

  test("空闲态支持 Enter 发送与 Shift+Enter 换行，运行态支持 steer / followUp / abort", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);
    const onAbort = vi.fn();

    const { rerender } = render(
      <Composer isRunning={false} isDormant={false} disabled={false} onSend={onSend} onAbort={onAbort} />,
    );

    const textarea = screen.getByPlaceholderText(/输入遥感分析指令/i);
    await user.type(textarea, "第一行{Shift>}{Enter}{/Shift}第二行");
    expect(onSend).not.toHaveBeenCalled();
    await user.type(textarea, "{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "第一行\n第二行" });

    useChatStore.setState({ queue: { steering: ["优先看波段 4"], followUp: ["导出报告"] } });
    rerender(
      <Composer isRunning={true} isDormant={false} disabled={false} onSend={onSend} onAbort={onAbort} />,
    );

    expect(screen.getByText(/优先看波段 4/)).toBeInTheDocument();
    expect(screen.getByText(/导出报告/)).toBeInTheDocument();

    // 运行中未输入内容时不渲染隐藏占位的插话/排队按钮，避免权限按钮左移
    expect(screen.queryByRole("button", { name: /插话/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /排队/ })).not.toBeInTheDocument();
    const permissionTrigger = screen.getByRole("button", { name: "权限模式" });
    const abortButton = screen.getByRole("button", { name: /中止/ });
    expect(permissionTrigger.parentElement?.nextElementSibling).toBe(abortButton);

    await user.type(textarea, "改成假彩色");
    await user.click(screen.getByRole("button", { name: /插话/ }));
    expect(onSend).toHaveBeenCalledWith({ text: "改成假彩色", mode: "steer" });
    expect(screen.queryByRole("button", { name: /插话/ })).not.toBeInTheDocument();

    await user.type(textarea, "完成后写报告");
    await user.click(screen.getByRole("button", { name: /排队/ }));
    expect(onSend).toHaveBeenCalledWith({ text: "完成后写报告", mode: "followUp" });

    await user.click(abortButton);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  test("消费 uiRequestStore.editorPrefill 填充输入框", () => {
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "prefill-1",
      method: "set_editor_text",
      text: "/plan 洪水分析",
    });

    render(
      <Composer
        isRunning={false}
        isDormant={false}
        disabled={false}
        onSend={async () => true}
        onAbort={() => {}}
      />,
    );

    expect(screen.getByDisplayValue("/plan 洪水分析")).toBeInTheDocument();
  });

  test("点击加号按钮弹出上传文件与快捷命令整合面板，上传文件形成标签并支持直接发送", async () => {
    const user = userEvent.setup();
    const upload = vi.spyOn(restApi, "uploadFile").mockResolvedValue({ path: "inputs/scene.tif" });
    const onSend = vi.fn(async () => true);

    render(
      <Composer
        isRunning={false}
        disabled={false}
        projectId="p1"
        onSend={onSend}
        onAbort={() => {}}
      />,
    );

    await user.click(screen.getByRole("button", { name: "上传文件与快捷命令" }));
    const listbox = screen.getByRole("listbox", { name: "快捷命令列表" });
    expect(within(listbox).getByRole("button", { name: /上传文件/ })).toBeVisible();
    expect(within(listbox).getByRole("option", { name: /\/plan/ })).toBeVisible();

    const fileInput = screen.getByLabelText("上传文件到对话") as HTMLInputElement;
    const file = new File(["raster"], "scene.tif", { type: "image/tiff" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(await screen.findByText("scene.tif")).toBeVisible();
    expect(upload).toHaveBeenCalledWith("p1", file, { autoRename: true });

    // 不输入正文也可直接点击发送按钮随消息发送文件
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith({
      text: "",
      files: ["inputs/scene.tif"],
    });
  });

  test("点击模型按钮弹出模型与思考强度选择层（不直接跳转设置），支持切换模型和思考强度", async () => {
    const user = userEvent.setup();
    const onSelectModel = vi.fn(async () => true);
    const onSelectThinkingLevel = vi.fn(async () => true);

    render(
      <Composer
        isRunning={false}
        disabled={false}
        projectId="p1"
        currentModel={{ provider: "h100", modelId: "qwen3-32b" }}
        thinkingLevel="medium"
        onSelectModel={onSelectModel}
        onSelectThinkingLevel={onSelectThinkingLevel}
        onSend={async () => true}
        onAbort={() => {}}
      />,
    );

    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    expect(useLayoutStore.getState().settingsOpen).toBe(false);
    const popover = await screen.findByRole("dialog", { name: "模型与思考强度" });
    const providerItem = within(popover).getByRole("menuitem", { name: /H100 节点/ });
    expect(providerItem).toBeVisible();

    await user.click(providerItem);
    await user.click(within(popover).getByRole("menuitemradio", { name: /Qwen3 Fast/ }));
    expect(onSelectModel).toHaveBeenCalledWith("h100", "qwen3-fast");

    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    const reopened = await screen.findByRole("dialog", { name: "模型与思考强度" });
    await user.click(within(reopened).getByRole("menuitem", { name: /思考强度/ }));
    await user.click(within(reopened).getByRole("menuitemradio", { name: "高" }));
    expect(onSelectThinkingLevel).toHaveBeenCalledWith("high");
  });

  test("发送按钮前的权限按钮支持在默认权限与 YOLO 权限之间切换", async () => {
    const user = userEvent.setup();
    const onSelectPermissionMode = vi.fn(async () => true);

    const { rerender } = render(
      <Composer
        isRunning={false}
        disabled={false}
        permissionMode="default"
        onSelectPermissionMode={onSelectPermissionMode}
        onSend={async () => true}
        onAbort={() => {}}
      />,
    );

    const trigger = screen.getByRole("button", { name: "权限模式" });
    expect(trigger).toHaveTextContent("默认权限");
    await user.click(trigger);

    const menu = screen.getByRole("menu", { name: "权限模式选择" });
    await user.click(within(menu).getByRole("menuitemradio", { name: /YOLO 权限/ }));
    expect(onSelectPermissionMode).toHaveBeenCalledWith("yolo");

    rerender(
      <Composer
        isRunning={false}
        disabled={false}
        permissionMode="yolo"
        onSelectPermissionMode={onSelectPermissionMode}
        onSend={async () => true}
        onAbort={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "权限模式" })).toHaveTextContent("YOLO 权限");
  });

  test("跨会话 s1->s2 切换清空草稿，草稿首次落盘 null->draftSessionId 保留草稿", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);

    const { rerender } = render(
      <Composer isRunning={false} disabled={false} projectId="p1" sessionId="s1" onSend={onSend} onAbort={() => {}} />,
    );
    const input = screen.getByPlaceholderText(/输入遥感分析指令/);
    await user.type(input, "会话一草稿");
    expect(input).toHaveValue("会话一草稿");

    rerender(
      <Composer isRunning={false} disabled={false} projectId="p1" sessionId="s2" onSend={onSend} onAbort={() => {}} />,
    );
    expect(input).toHaveValue("");

    rerender(
      <Composer
        isRunning={false}
        disabled={false}
        projectId="p1"
        sessionId={null}
        draftSessionId={null}
        onSend={onSend}
        onAbort={() => {}}
      />,
    );
    await user.type(input, "草稿转正保留");
    rerender(
      <Composer
        isRunning={false}
        disabled={false}
        projectId="p1"
        sessionId="s-draft"
        draftSessionId="s-draft"
        onSend={onSend}
        onAbort={() => {}}
      />,
    );
    expect(input).toHaveValue("草稿转正保留");
  });

  test("在途上传于切会话或切项目后中止，成功与失败路径均不触发跨上下文通知或刷新", async () => {
    useWorkspaceStore.setState({ versions: {}, fileReference: null, mapRequest: 0 });
    useUiRequestStore.getState().resetSessionState();
    const invalidateSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");

    let resolveUpload!: (v: { path: string }) => void;
    let rejectUpload!: (err: Error) => void;
    const uploadSpy = vi
      .spyOn(restApi, "uploadFile")
      .mockImplementationOnce(() => new Promise<{ path: string }>((resolve) => { resolveUpload = resolve; }))
      .mockImplementationOnce(() => new Promise<{ path: string }>((_, reject) => { rejectUpload = reject; }));

    try {
      const { rerender } = render(
        <Composer isRunning={false} disabled={false} projectId="p1" sessionId="s1" onSend={async () => true} onAbort={() => {}} />,
      );

      const fileInput = screen.getByLabelText("上传文件到对话") as HTMLInputElement;
      const firstFile = new File(["tif"], "scene-a.tif", { type: "image/tiff" });
      fireEvent.change(fileInput, { target: { files: [firstFile] } });
      expect(uploadSpy).toHaveBeenCalledTimes(1);

      // 切换会话后前一次上传成功返回：不得 invalidate 或推通知，也不得残留附件标签
      rerender(
        <Composer isRunning={false} disabled={false} projectId="p1" sessionId="s2" onSend={async () => true} onAbort={() => {}} />,
      );
      await act(async () => {
        resolveUpload({ path: "inputs/scene-a.tif" });
      });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(useUiRequestStore.getState().notifications).toEqual([]);
      expect(screen.queryByText("scene-a.tif")).not.toBeInTheDocument();

      // 再测试失败路径：切换项目后上传拒绝，也不得弹出跨项目错误通知
      const secondFile = new File(["tif"], "scene-b.tif", { type: "image/tiff" });
      fireEvent.change(fileInput, { target: { files: [secondFile] } });
      rerender(
        <Composer isRunning={false} disabled={false} projectId="p2" sessionId="s3" onSend={async () => true} onAbort={() => {}} />,
      );
      await act(async () => {
        rejectUpload(new Error("disk full"));
      });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(useUiRequestStore.getState().notifications).toEqual([]);
    } finally {
      uploadSpy.mockRestore();
      invalidateSpy.mockRestore();
    }
  });

  test("未知斜杠命令按 Enter 阻止直接发送，Tab 强制回填前缀而不执行", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);

    render(
      <Composer
        isRunning={false}
        disabled={false}
        slashCommands={[{ name: "plan", description: "生成计划", source: "skill" }]}
        onSend={onSend}
        onAbort={() => {}}
      />,
    );

    const input = screen.getByPlaceholderText(/输入遥感分析指令/);
    await user.type(input, "/unknown_cmd{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("/unknown_cmd");

    await user.clear(input);
    await user.type(input, "/plan");
    await user.keyboard("{Tab}");
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("/plan ");
  });
});

describe("ModelPickerPopover", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("子菜单打开时按原生 Escape 仅关闭子菜单，保留外层模型 Popover 打开", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
      models: [
        {
          provider: "anthropic",
          id: "claude-sonnet",
          name: "Claude Sonnet",
          reasoning: true,
        },
      ],
      defaultModel: null,
    });

    render(
      <ModelPickerPopover
        currentModel={null}
        onSelectModel={vi.fn(() => true)}
        onSelectThinkingLevel={vi.fn(() => true)}
        onManageModels={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    const popover = await screen.findByRole("dialog", { name: "模型与思考强度" });
    const providerTrigger = await within(popover).findByRole("menuitem", { name: /anthropic/ });

    fireEvent.keyDown(providerTrigger, { key: "ArrowRight" });
    const leaf = await screen.findByRole("menuitemradio", { name: /Claude Sonnet/ });

    // 分发真实 KeyboardEvent 模拟浏览器冒泡链，验证不会连带关闭外层 Popover
    act(() => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      leaf.dispatchEvent(event);
    });

    expect(screen.queryByRole("menu", { name: "anthropic 模型" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
  });
});

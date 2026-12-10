import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { restApi } from "@/protocol/rest";
import { useChatStore, type ToolCallState } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { Composer } from "./composer.js";
import { MessageList, splitCompletedMarkdownBlocks } from "./message-list.js";
import { ModelPickerPopover } from "./model-picker-popover.js";
import { registerToolCard, ToolCardHost } from "./tool-registry.js";

describe("tool card registry & DefaultToolCard", () => {
  const sample: ToolCallState = {
    id: "tc1", name: "bash", args: { command: "gdalinfo scene.tif" }, argsText: '{"command":"gdalinfo scene.tif"}',
    status: "done", partialResult: { content: [{ type: "text", text: "scanning..." }] },
    result: { content: [{ type: "text", text: "Size is 1024, 1024" }] }, isError: false, durationMs: 120,
  };

  test("默认折叠卡片展示中文动作名与流式输出；精确/正则专用渲染器注册与注销", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ToolCardHost toolCall={sample} />);
    expect(screen.getByText("执行本地命令")).toBeInTheDocument();
    expect(screen.getByText("120ms")).toBeInTheDocument();
    expect(screen.queryByText("Size is 1024, 1024")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /执行本地命令/i }));
    expect(screen.getByText(/"command": "gdalinfo scene\.tif"/)).toBeInTheDocument();
    expect(screen.getByText(/Size is 1024, 1024/)).toBeInTheDocument();

    rerender(<ToolCardHost toolCall={{ ...sample, status: "running", result: undefined, durationMs: undefined }} />);
    expect(screen.getByText("实时输出")).toBeInTheDocument();
    expect(screen.getByText(/scanning\.\.\./)).toBeInTheDocument();

    rerender(<ToolCardHost toolCall={{ ...sample, status: "interrupted", result: undefined, durationMs: undefined }} />);
    expect(screen.getByText("中断前的部分输出")).toBeInTheDocument();
    expect(screen.getByText(/scanning\.\.\./)).toBeInTheDocument();
    expect(screen.queryByText("实时输出")).not.toBeInTheDocument();

    const unExact = registerToolCard("geo_view", ({ toolCall }) => <div data-testid="custom-gv">专用:{toolCall.id}</div>);
    const unMcp = registerToolCard(/^mcp__/, ({ toolCall }) => <div data-testid="custom-mcp">MCP:{toolCall.name}</div>);
    rerender(<ToolCardHost toolCall={{ ...sample, id: "gv1", name: "geo_view" }} />);
    expect(screen.getByTestId("custom-gv")).toHaveTextContent("专用:gv1");
    rerender(<ToolCardHost toolCall={{ ...sample, id: "m1", name: "mcp__ers__flood" }} />);
    expect(screen.getByTestId("custom-mcp")).toHaveTextContent("MCP:mcp__ers__flood");
    unExact(); unMcp();
    rerender(<ToolCardHost toolCall={{ ...sample, id: "gv1", name: "geo_view" }} />);
    expect(screen.getByText("生成影像视图")).toBeInTheDocument();

    rerender(<ToolCardHost toolCall={{ id: "tc-int", name: "geo_band_stats", args: { asset: "a20" }, argsText: '{"asset":"a20"}', status: "interrupted" }} />);
    expect(screen.getByText("波段统计")).toBeInTheDocument();
    expect(document.querySelector('[data-icon="Loader2"]')).toBeNull();
    expect(document.querySelector('[data-icon="AlertTriangle"]')).not.toBeNull();
    await user.click(screen.getByRole("button", { name: /波段统计/i }));
    expect(screen.getByText("该步骤未完成，对话已中断")).toBeInTheDocument();
  });
});

describe("MessageList", () => {
  beforeEach(() => { useChatStore.getState().reset(); });

  test("splitCompletedMarkdownBlocks 仅在非代码块/非表格空白行处冻结已完成块", () => {
    const md = "第一段结论\n\n```python\na = 1\n\nb = 2\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n尾段进行中";
    const { completed, tail } = splitCompletedMarkdownBlocks(md);
    expect(completed).toEqual(["第一段结论", "```python\na = 1\n\nb = 2\n```"]);
    expect(tail).toContain("| A | B |");
    expect(tail).toContain("尾段进行中");
    const unclosed = splitCompletedMarkdownBlocks("前言\n\n```ts\nline1\n\nline2");
    expect(unclosed.completed).toEqual(["前言"]);
    expect(unclosed.tail).toBe("```ts\nline1\n\nline2");
  });

  test("渲染消息流/工具卡/重试提示，思考块流式自动展开、转正文自动收起并支持手动切换", async () => {
    const user = userEvent.setup();
    useChatStore.setState({
      items: [
        { id: "u1", kind: "user", timestamp: 1000, text: "分析 scene.tif 洪水范围", images: [] },
        { id: "a1", kind: "assistant", timestamp: 1001, isStreaming: true, blocks: [
          { type: "thinking", thinking: "第一步：读取投影信息\n\n\n\n第二步：核对波段" },
          { type: "toolCall", toolCallId: "tc-geo" },
        ] },
      ],
      toolCalls: { "tc-geo": { id: "tc-geo", name: "geo_inspect", args: { path: "data/scene.tif" }, argsText: '{"path":"data/scene.tif"}', status: "running" } },
      retryNotice: "正在自动重试 (1/3)：429",
    });

    render(<MessageList><div data-testid="inline-slot">内联审批</div></MessageList>);
    expect(screen.getByText("分析 scene.tif 洪水范围")).toBeInTheDocument();
    expect(screen.getByText("勘查影像元数据")).toBeInTheDocument();
    expect(screen.getByText("正在自动重试 (1/3)：429")).toBeInTheDocument();
    expect(screen.getByTestId("inline-slot")).toBeInTheDocument();
    // 只有思考块在最后时流式展开；此处后面已有 toolCall，故默认收起，点击可展开
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText(/第一步：读取投影信息/).textContent).toBe("第一步：读取投影信息\n\n第二步：核对波段");

    // 纯思考块流式自动展开，进入正文后自动收起并保持收起直到手动展开
    act(() => useChatStore.setState({ items: [{ id: "a-t", kind: "assistant", timestamp: 1002, isStreaming: true, blocks: [{ type: "thinking", thinking: "第一步：读取投影信息\n\n\n\n第二步：核对波段" }] }] }));
    expect(screen.getByText(/第二步：核对波段/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText(/第二步：核对波段/)).toBeVisible();

    act(() => useChatStore.setState({ items: [{ id: "a-t", kind: "assistant", timestamp: 1002, isStreaming: true, blocks: [{ type: "thinking", thinking: "第一步\n\n第二步：核对波段" }, { type: "text", text: "影像为 EPSG:32650 投影。" }] }] }));
    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    expect(screen.getByText("影像为 EPSG:32650 投影。")).toBeInTheDocument();

    act(() => useChatStore.setState({ items: [{ id: "a-t", kind: "assistant", timestamp: 1002, isStreaming: false, blocks: [{ type: "thinking", thinking: "第一步\n\n第二步：核对波段" }, { type: "text", text: "影像为 EPSG:32650 投影。" }] }] }));
    expect(screen.queryByText(/第二步：核对波段/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText(/第二步：核对波段/)).toBeVisible();
  });
});

describe("Composer & Slash Command Popover", () => {
  beforeEach(() => {
    useChatStore.getState().reset(); useUiRequestStore.getState().resetSessionState(); useLayoutStore.getState().reset();
    vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
      models: [
        { provider: "h100", id: "qwen3-32b", name: "Qwen3 32B", reasoning: true, input: ["text", "image"], thinkingLevels: ["off", "low", "medium", "high"] },
        { provider: "h100", id: "qwen3-fast", name: "Qwen3 Fast", reasoning: false, input: ["text"], thinkingLevels: ["off"] },
      ],
      providers: [{ id: "h100", name: "H100 节点", kind: "custom", hasApiKey: true, headerKeys: [], builtinModelCount: 0, customModels: [], totalModelCount: 2 }],
      presets: [], defaultModel: { provider: "h100", modelId: "qwen3-32b" }, defaultThinkingLevel: "medium",
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  test("斜杠命令面板、过滤/回填/失败保留、未知命令阻止、Tab 回填与 editorPrefill", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true), onCompact = vi.fn(async () => true);
    useUiRequestStore.getState().receiveRequest({ type: "extension_ui_request", id: "pf", method: "set_editor_text", text: "/plan 洪水分析" });
    render(<Composer isRunning={false} disabled={false} slashCommands={[{ name: "plan", description: "生成计划", source: "skill" }]} onSend={onSend} onCompact={onCompact} onAbort={() => {}} />);
    const input = screen.getByRole("textbox");
    expect(input).toHaveValue("/plan 洪水分析");
    expect(screen.queryByRole("button", { name: "/plan" })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "/");
    expect(screen.getByRole("listbox", { name: "快捷命令列表" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/compact/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/todos/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/export/ })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, "/pl{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "/plan" });

    await user.type(input, "/co{Enter}");
    expect(input).toHaveValue("/compact ");
    await user.type(input, "保留坐标系信息{Enter}");
    expect(onCompact).toHaveBeenCalledWith("保留坐标系信息");

    await user.type(input, "/unknown_cmd{Enter}");
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("/unknown_cmd");

    await user.clear(input);
    await user.type(input, "/plan");
    await user.keyboard("{Tab}");
    expect(input).toHaveValue("/plan ");

    onSend.mockResolvedValueOnce(false);
    await user.clear(input);
    await user.type(input, "/pl{Enter}");
    expect(input).toHaveValue("/plan");
  });

  test.each([
    { source: "edit", submitted: "正在发送", expected: "正在发送" },
    { source: "prefill", submitted: "正在发送", expected: "正在发送" },
    { source: "edit", submitted: "/pl", expected: "/plan" },
    { source: "prefill", submitted: "/pl", expected: "/plan" },
  ])("发送 $submitted 后保留等待期间的草稿 $source", async ({ source, submitted, expected }) => {
    const user = userEvent.setup();
    let finishSend!: (ok: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>((r) => { finishSend = r; }));
    render(<Composer isRunning={false} isDormant disabled={false} onSend={onSend} onAbort={() => {}} />);
    const input = screen.getByRole("textbox");
    await user.type(input, `${submitted}{Enter}`);
    expect(onSend).toHaveBeenCalledWith({ text: expected });
    if (source === "edit") { await user.clear(input); await user.type(input, "后续草稿"); }
    else act(() => useUiRequestStore.getState().receiveRequest({ type: "extension_ui_request", method: "set_editor_text", id: "next", text: "后续草稿" }));
    await act(async () => finishSend(true));
    expect(input).toHaveValue("后续草稿");
  });

  test("Enter/Shift+Enter、运行态 steer/followUp/abort、上传发送、模型与权限切换、会话切换草稿与在途上传隔离", async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true), onAbort = vi.fn(), onSelectModel = vi.fn(async () => true);
    const onSelectThinking = vi.fn(async () => true), onSelectPerm = vi.fn(async () => true);
    const upload = vi.spyOn(restApi, "uploadFile").mockResolvedValue({ path: "inputs/scene.tif" });

    const { rerender } = render(
      <Composer isRunning={false} isDormant={false} disabled={false} projectId="p1" sessionId="s1"
        currentModel={{ provider: "h100", modelId: "qwen3-32b" }} thinkingLevel="medium" permissionMode="default"
        onSelectModel={onSelectModel} onSelectThinkingLevel={onSelectThinking} onSelectPermissionMode={onSelectPerm}
        onSend={onSend} onAbort={onAbort} />,
    );
    const ta = screen.getByPlaceholderText(/输入遥感分析指令/i);
    await user.type(ta, "第一行{Shift>}{Enter}{/Shift}第二行{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "第一行\n第二行" });

    // 模型与思考强度选择层
    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    expect(useLayoutStore.getState().settingsOpen).toBe(false);
    const pop = await screen.findByRole("dialog", { name: "模型与思考强度" });
    await user.click(within(pop).getByRole("menuitem", { name: /H100 节点/ }));
    await user.click(within(pop).getByRole("menuitemradio", { name: /Qwen3 Fast/ }));
    expect(onSelectModel).toHaveBeenCalledWith("h100", "qwen3-fast");
    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    const pop2 = await screen.findByRole("dialog", { name: "模型与思考强度" });
    await user.click(within(pop2).getByRole("menuitem", { name: /思考强度/ }));
    await user.click(within(pop2).getByRole("menuitemradio", { name: "高" }));
    expect(onSelectThinking).toHaveBeenCalledWith("high");

    // 权限模式切换
    await user.click(screen.getByRole("button", { name: "权限模式" }));
    await user.click(within(screen.getByRole("menu", { name: "权限模式选择" })).getByRole("menuitemradio", { name: /YOLO 权限/ }));
    expect(onSelectPerm).toHaveBeenCalledWith("yolo");

    // 加号菜单上传并无正文发送
    await user.click(screen.getByRole("button", { name: "上传文件与快捷命令" }));
    expect(within(screen.getByRole("listbox", { name: "快捷命令列表" })).getByRole("button", { name: /上传文件/ })).toBeVisible();
    const fileInput = screen.getByLabelText("上传文件到对话") as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(["raster"], "scene.tif", { type: "image/tiff" })] } });
    expect(await screen.findByText("scene.tif")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenLastCalledWith({ text: "", files: ["inputs/scene.tif"] });

    // 运行态 queue、插话、排队、中止
    useChatStore.setState({ queue: { steering: ["优先看波段 4"], followUp: ["导出报告"] } });
    rerender(<Composer isRunning isDormant={false} disabled={false} projectId="p1" sessionId="s1" permissionMode="yolo" onSend={onSend} onAbort={onAbort} />);
    expect(screen.getByText(/优先看波段 4/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /插话/ })).not.toBeInTheDocument();
    const abortBtn = screen.getByRole("button", { name: /中止/ });
    expect(screen.getByRole("button", { name: "权限模式" }).parentElement?.nextElementSibling).toBe(abortBtn);
    await user.type(ta, "改成假彩色");
    await user.click(screen.getByRole("button", { name: /插话/ }));
    expect(onSend).toHaveBeenLastCalledWith({ text: "改成假彩色", mode: "steer" });
    await user.type(ta, "完成后写报告");
    await user.click(screen.getByRole("button", { name: /排队/ }));
    expect(onSend).toHaveBeenLastCalledWith({ text: "完成后写报告", mode: "followUp" });
    await user.click(abortBtn);
    expect(onAbort).toHaveBeenCalledTimes(1);

    // 跨会话切换清空草稿，草稿转正保留；在途上传跨上下文隔离
    await user.type(ta, "会话一草稿");
    rerender(<Composer isRunning={false} disabled={false} projectId="p1" sessionId="s2" onSend={onSend} onAbort={onAbort} />);
    expect(ta).toHaveValue("");
    rerender(<Composer isRunning={false} disabled={false} projectId="p1" sessionId={null} draftSessionId={null} onSend={onSend} onAbort={onAbort} />);
    await user.type(ta, "草稿转正保留");
    rerender(<Composer isRunning={false} disabled={false} projectId="p1" sessionId="s-draft" draftSessionId="s-draft" onSend={onSend} onAbort={onAbort} />);
    expect(ta).toHaveValue("草稿转正保留");

    useWorkspaceStore.setState({ versions: {}, fileReference: null, mapRequest: 0 });
    useUiRequestStore.getState().resetSessionState();
    const invSpy = vi.spyOn(useWorkspaceStore.getState(), "invalidate");
    let resUp!: (v: { path: string }) => void, rejUp!: (e: Error) => void;
    upload.mockReset()
      .mockImplementationOnce(() => new Promise((r) => { resUp = r; }))
      .mockImplementationOnce(() => new Promise((_, j) => { rejUp = j; }));
    fireEvent.change(fileInput, { target: { files: [new File(["a"], "a.tif")] } });
    rerender(<Composer isRunning={false} disabled={false} projectId="p1" sessionId="s9" onSend={onSend} onAbort={onAbort} />);
    await act(async () => resUp({ path: "inputs/a.tif" }));
    fireEvent.change(fileInput, { target: { files: [new File(["b"], "b.tif")] } });
    rerender(<Composer isRunning={false} disabled={false} projectId="p2" sessionId="s10" onSend={onSend} onAbort={onAbort} />);
    await act(async () => rejUp(new Error("disk full")));
    expect(invSpy).not.toHaveBeenCalled();
    expect(useUiRequestStore.getState().notifications).toEqual([]);
  });
});

describe("ModelPickerPopover", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test("子菜单打开时按原生 Escape 仅关闭子菜单，保留外层模型 Popover 打开", async () => {
    const user = userEvent.setup();
    vi.spyOn(restApi, "getModelSettings").mockResolvedValue({
      models: [{ provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet", reasoning: true }],
      defaultModel: null,
    });
    render(<ModelPickerPopover currentModel={null} onSelectModel={vi.fn(() => true)} onSelectThinkingLevel={vi.fn(() => true)} onManageModels={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "选择模型与思考强度" }));
    const pop = await screen.findByRole("dialog", { name: "模型与思考强度" });
    fireEvent.keyDown(await within(pop).findByRole("menuitem", { name: /anthropic/ }), { key: "ArrowRight" });
    const leaf = await screen.findByRole("menuitemradio", { name: /Claude Sonnet/ });
    act(() => { leaf.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(screen.queryByRole("menu", { name: "anthropic 模型" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "模型与思考强度" })).toBeInTheDocument();
  });
});

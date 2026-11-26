import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useChatStore, type ToolCallState } from "@/stores/chat-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { Composer } from "./composer.js";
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

  test("未注册工具回退到默认折叠卡片，点击展开展示参数、增量输出与最终结果", async () => {
    const user = userEvent.setup();
    render(<ToolCardHost toolCall={sampleToolCall} />);

    expect(screen.getByText("bash")).toBeInTheDocument();
    expect(screen.getByText("120ms")).toBeInTheDocument();
    expect(screen.queryByText("Size is 1024, 1024")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /bash/i }));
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
    await user.click(screen.getByRole("button", { name: /bash/i }));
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
    expect(screen.getByText("geo_view")).toBeInTheDocument();
  });
});

describe("MessageList", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
  });

  test("渲染用户消息、流式助手文本、可折叠思考块、工具卡片与系统重试提示", async () => {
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
    expect(screen.getByText("geo_inspect")).toBeInTheDocument();
    expect(screen.getByText("正在自动重试 (1/3)：429")).toBeInTheDocument();
    expect(screen.getByTestId("inline-slot")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /思考过程/i }));
    expect(screen.getByText("先检查影像坐标系与有效率")).toBeInTheDocument();
  });
});

describe("Composer", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
  });

  test.each(["edit", "prefill"])("发送完成后保留等待期间的草稿 %s", async (source) => {
    const user = userEvent.setup();
    let finishSend!: (ok: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { finishSend = resolve; }));
    render(<Composer isRunning={false} isDormant disabled={false} onSend={onSend} onAbort={() => {}} />);
    const input = screen.getByRole("textbox");
    await user.type(input, "正在发送{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "正在发送", attachments: [] });
    if (source === "edit") {
      await user.clear(input);
      await user.type(input, "后续草稿");
    } else {
      act(() => useUiRequestStore.getState().receiveRequest({
        type: "extension_ui_request", method: "set_editor_text", id: "next", text: "后续草稿",
      }));
    }
    await act(async () => finishSend(true));
    expect(input).toHaveValue("后续草稿");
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
    expect(onSend).toHaveBeenCalledWith({ text: "第一行\n第二行", attachments: [] });

    useChatStore.setState({ queue: { steering: ["优先看波段 4"], followUp: ["导出报告"] } });
    rerender(
      <Composer isRunning={true} isDormant={false} disabled={false} onSend={onSend} onAbort={onAbort} />,
    );

    expect(screen.getByText(/优先看波段 4/)).toBeInTheDocument();
    expect(screen.getByText(/导出报告/)).toBeInTheDocument();

    await user.type(textarea, "改成假彩色");
    await user.click(screen.getByRole("button", { name: /插话/ }));
    expect(onSend).toHaveBeenCalledWith({ text: "改成假彩色", attachments: [], mode: "steer" });

    await user.type(textarea, "完成后写报告");
    await user.click(screen.getByRole("button", { name: /排队/ }));
    expect(onSend).toHaveBeenCalledWith({ text: "完成后写报告", attachments: [], mode: "followUp" });

    await user.click(screen.getByRole("button", { name: /中止/ }));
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
});

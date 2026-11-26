import type { JsonAgentSessionEvent, SessionEntry } from "@rspi/protocol";
import { beforeEach, describe, expect, test } from "vitest";
import { useChatStore } from "./chat-store.js";

const emptyUsage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("useChatStore", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
  });

  test("无 partial 时按 contentIndex 增量拼接思考、文本与工具参数，并由 message_end 权威校正", () => {
    const store = useChatStore.getState();

    store.applyEvent({
      type: "message_start",
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "pending",
        timestamp: 1000,
      },
    } as JsonAgentSessionEvent);

    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先检查" },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "影像元数据" },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "正在执行 " },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "bash 命令" },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "tc1", toolName: "bash" },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '{"command":"ls' },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: ' -la"}' },
    } as JsonAgentSessionEvent);

    let state = useChatStore.getState();
    expect(state.items).toHaveLength(1);
    const streaming = state.items[0];
    expect(streaming.kind).toBe("assistant");
    if (streaming.kind === "assistant") {
      expect(streaming.isStreaming).toBe(true);
      expect(streaming.blocks).toEqual([
        { type: "thinking", thinking: "先检查影像元数据" },
        { type: "text", text: "正在执行 bash 命令" },
        { type: "toolCall", toolCallId: "tc1" },
      ]);
    }
    expect(state.toolCalls.tc1).toMatchObject({
      id: "tc1",
      name: "bash",
      status: "streaming_args",
      argsText: '{"command":"ls -la"}',
    });

    // message_end 以权威最终内容覆盖校正
    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先检查影像元数据。" },
          { type: "text", text: "正在执行目录检查。" },
          { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls -la" } },
        ],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: { ...emptyUsage, totalTokens: 55 },
        stopReason: "toolUse",
        timestamp: 1000,
      },
    } as JsonAgentSessionEvent);

    state = useChatStore.getState();
    const finalized = state.items[0];
    if (finalized.kind === "assistant") {
      expect(finalized.isStreaming).toBe(false);
      expect(finalized.stopReason).toBe("toolUse");
      expect(finalized.blocks).toEqual([
        { type: "thinking", thinking: "先检查影像元数据。" },
        { type: "text", text: "正在执行目录检查。" },
        { type: "toolCall", toolCallId: "tc1" },
      ]);
    }
    expect(state.toolCalls.tc1.args).toEqual({ command: "ls -la" });
    expect(state.streamingMessageId).toBeNull();
  });

  test("工具执行事件与 toolResult 消息合并至同一 toolCalls 条目而不新增孤立气泡", () => {
    const store = useChatStore.getState();

    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-run", name: "bash", arguments: { command: "echo ok" } }],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "toolUse",
        timestamp: 2000,
      },
    } as JsonAgentSessionEvent);

    store.applyEvent({
      type: "tool_execution_start",
      toolCallId: "tc-run",
      toolName: "bash",
      args: { command: "echo ok" },
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().toolCalls["tc-run"].status).toBe("running");

    store.applyEvent({
      type: "tool_execution_update",
      toolCallId: "tc-run",
      toolName: "bash",
      args: { command: "echo ok" },
      partialResult: { content: [{ type: "text", text: "partial..." }], details: {} },
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().toolCalls["tc-run"].partialResult).toEqual({
      content: [{ type: "text", text: "partial..." }],
      details: {},
    });

    store.applyEvent({
      type: "tool_execution_end",
      toolCallId: "tc-run",
      toolName: "bash",
      result: { content: [{ type: "text", text: "ok\n" }], details: {} },
      isError: false,
      durationMs: 42,
    } as JsonAgentSessionEvent);

    store.applyEvent({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "tc-run",
        toolName: "bash",
        content: [{ type: "text", text: "ok\n" }],
        isError: false,
        timestamp: 2050,
        durationMs: 42,
      },
    } as JsonAgentSessionEvent);

    const state = useChatStore.getState();
    expect(state.items).toHaveLength(1);
    expect(state.toolCalls["tc-run"]).toMatchObject({
      id: "tc-run",
      status: "done",
      isError: false,
      durationMs: 42,
      result: { content: [{ type: "text", text: "ok\n" }], details: {} },
    });
  });

  test("审批挂起刷新时 REST 历史与 WS tail 回放双向对账不产生重复气泡", () => {
    const store = useChatStore.getState();

    const persisted: SessionEntry[] = [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-11-26T12:00:00.000Z",
        message: { role: "user", content: "检查数据目录", timestamp: 100 },
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-11-26T12:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "我将运行 ls" },
            { type: "toolCall", id: "tc-approval", name: "bash", arguments: { command: "ls" } },
          ],
          api: "openai-completions",
          provider: "mock",
          model: "qwen3",
          responseId: "resp-1",
          usage: emptyUsage,
          stopReason: "toolUse",
          timestamp: 101,
        },
      },
    ] as SessionEntry[];

    store.hydrateEntries(persisted);
    expect(useChatStore.getState().items).toHaveLength(2);

    // 模拟刷新后 WS 重放当前未 settled 轮次的 tail 事件
    store.applyEvent({
      type: "message_start",
      message: { role: "user", content: "检查数据目录", timestamp: 100 },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_end",
      message: { role: "user", content: "检查数据目录", timestamp: 100 },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_start",
      message: {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "pending",
        timestamp: 101,
      },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "我将运行 ls" },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "我将运行 ls" },
          { type: "toolCall", id: "tc-approval", name: "bash", arguments: { command: "ls" } },
        ],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        responseId: "resp-1",
        usage: emptyUsage,
        stopReason: "toolUse",
        timestamp: 101,
      },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "tool_execution_start",
      toolCallId: "tc-approval",
      toolName: "bash",
      args: { command: "ls" },
    } as JsonAgentSessionEvent);

    const state = useChatStore.getState();
    expect(state.items).toHaveLength(2);
    expect(state.items[0].kind).toBe("user");
    expect(state.items[1].kind).toBe("assistant");
    expect(state.toolCalls["tc-approval"].status).toBe("running");
  });

  test("缓冲溢出重连后 mergeHistory 对已渲染的实时消息原地绑定 entryId 且不重复", () => {
    const store = useChatStore.getState();

    store.applyEvent({
      type: "message_end",
      message: { role: "user", content: "你好", timestamp: 500 },
    } as JsonAgentSessionEvent);
    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "你好，请上传影像" }],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "stop",
        timestamp: 501,
      },
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().items).toHaveLength(2);

    store.mergeHistory([
      {
        type: "message",
        id: "e10",
        parentId: null,
        timestamp: "2026-11-26T12:05:00.000Z",
        message: { role: "user", content: "你好", timestamp: 500 },
      },
      {
        type: "message",
        id: "e11",
        parentId: "e10",
        timestamp: "2026-11-26T12:05:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "你好，请上传影像" }],
          api: "openai-completions",
          provider: "mock",
          model: "qwen3",
          usage: emptyUsage,
          stopReason: "stop",
          timestamp: 501,
        },
      },
    ] as SessionEntry[]);

    const state = useChatStore.getState();
    expect(state.items).toHaveLength(2);
    expect(state.items[0].entryId).toBe("e10");
    expect(state.items[1].entryId).toBe("e11");
  });

  test("正确处理队列、压缩、异常终止与重试状态", () => {
    const store = useChatStore.getState();

    store.applyEvent({
      type: "queue_update",
      steering: ["优先查看波段数"],
      followUp: ["再导出报告"],
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().queue).toEqual({
      steering: ["优先查看波段数"],
      followUp: ["再导出报告"],
    });

    store.applyEvent({ type: "compaction_start", reason: "manual" } as JsonAgentSessionEvent);
    expect(useChatStore.getState().isCompacting).toBe(true);
    store.applyEvent({
      type: "compaction_end",
      reason: "manual",
      aborted: false,
      willRetry: false,
      result: { summary: "已压缩早期上下文", firstKeptEntryId: "e5", tokensBefore: 12000 },
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().isCompacting).toBe(false);

    store.applyEvent({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: "429",
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().retryNotice).toContain("1/3");
    store.applyEvent({ type: "auto_retry_end", success: true, attempt: 1 } as JsonAgentSessionEvent);
    expect(useChatStore.getState().retryNotice).toBeNull();

    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "部分输出" }],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "error",
        errorMessage: "上游模型超时",
        timestamp: 900,
      },
    } as JsonAgentSessionEvent);
    const last = useChatStore.getState().items.at(-1);
    expect(last?.kind).toBe("assistant");
    if (last?.kind === "assistant") {
      expect(last.stopReason).toBe("error");
      expect(last.errorMessage).toBe("上游模型超时");
    }
  });

  test("长回复溢出缺失 message_start 时，message_end 命中已持久化条目后清除临时占位项不重复", () => {
    const store = useChatStore.getState();
    store.hydrateEntries([
      {
        type: "message",
        id: "e-long",
        parentId: null,
        timestamp: "2026-11-26T12:00:00.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "完整长回复内容" },
            { type: "toolCall", id: "tc-long", name: "bash", arguments: { command: "ls" } },
          ],
          api: "openai-completions",
          provider: "mock",
          model: "qwen3",
          usage: emptyUsage,
          stopReason: "toolUse",
          timestamp: 777,
        },
      } as SessionEntry,
    ]);

    // 模拟环形缓冲挤掉了 message_start，tail 直接从 message_update 进来
    store.applyEvent({
      type: "message_update",
      usage: emptyUsage,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "尾部片段" },
    } as JsonAgentSessionEvent);
    expect(useChatStore.getState().items).toHaveLength(2);

    // 紧接着 message_end 到达并按指纹命中 e-long，应清理临时流式气泡
    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "完整长回复内容" },
          { type: "toolCall", id: "tc-long", name: "bash", arguments: { command: "ls" } },
        ],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "toolUse",
        timestamp: 777,
      },
    } as JsonAgentSessionEvent);

    const state = useChatStore.getState();
    expect(state.items).toHaveLength(1);
    expect(state.items[0].entryId).toBe("e-long");
    expect(state.streamingMessageId).toBeNull();
  });

  test("工具参数流式中断（stopReason aborted/error）时工具卡片退出 streaming_args 收口为 error", () => {
    const store = useChatStore.getState();
    store.applyEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-aborted", name: "bash", arguments: { command: "sleep 99" } }],
        api: "openai-completions",
        provider: "mock",
        model: "qwen3",
        usage: emptyUsage,
        stopReason: "aborted",
        timestamp: 888,
      },
    } as JsonAgentSessionEvent);

    expect(useChatStore.getState().toolCalls["tc-aborted"].status).toBe("error");
    expect(useChatStore.getState().toolCalls["tc-aborted"].isError).toBe(true);
  });
});

import type { JsonAgentSessionEvent, SessionEntry } from "@rspi/protocol";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useChatStore } from "./chat-store.js";

const usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const asst = (content: unknown[], extra: Record<string, unknown> = {}) =>
  ({ role: "assistant", content, api: "openai-completions", provider: "mock", model: "qwen3", usage, stopReason: "stop", timestamp: 1000, ...extra });
const userMsg = (content: string, timestamp = 100) => ({ role: "user", content, timestamp });
const ev = (obj: Record<string, unknown>) => obj as JsonAgentSessionEvent;
const upd = (assistantMessageEvent: Record<string, unknown>) => ev({ type: "message_update", usage, assistantMessageEvent });
const msgEntry = (id: string, message: Record<string, unknown>, parentId: string | null = null) =>
  ({ type: "message", id, parentId, timestamp: "2026-11-26T12:00:00.000Z", message }) as unknown as SessionEntry;

describe("useChatStore", () => {
  beforeEach(() => { useChatStore.getState().reset(); });

  test("按 contentIndex 增量拼接思考/文本/工具参数并由 message_end 权威校正", () => {
    const s = useChatStore.getState();
    s.applyEvent(ev({ type: "message_start", message: asst([], { stopReason: "pending" }) }));
    for (const a of [
      { type: "thinking_start", contentIndex: 0 }, { type: "thinking_delta", contentIndex: 0, delta: "先检查" }, { type: "thinking_delta", contentIndex: 0, delta: "影像元数据" },
      { type: "text_start", contentIndex: 1 }, { type: "text_delta", contentIndex: 1, delta: "正在执行 " }, { type: "text_delta", contentIndex: 1, delta: "bash 命令" },
      { type: "toolcall_start", contentIndex: 2, id: "tc1", toolName: "bash" }, { type: "toolcall_delta", contentIndex: 2, delta: '{"command":"ls' }, { type: "toolcall_delta", contentIndex: 2, delta: ' -la"}' },
    ]) s.applyEvent(upd(a));

    let st = useChatStore.getState();
    expect(st.items).toHaveLength(1);
    expect(st.items[0]).toMatchObject({ kind: "assistant", isStreaming: true, blocks: [{ type: "thinking", thinking: "先检查影像元数据" }, { type: "text", text: "正在执行 bash 命令" }, { type: "toolCall", toolCallId: "tc1" }] });
    expect(st.toolCalls.tc1).toMatchObject({ id: "tc1", name: "bash", status: "streaming_args", argsText: '{"command":"ls -la"}' });

    s.applyEvent(ev({ type: "message_end", message: asst([{ type: "thinking", thinking: "先检查影像元数据。" }, { type: "text", text: "正在执行目录检查。" }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls -la" } }], { stopReason: "toolUse", usage: { ...usage, totalTokens: 55 } }) }));
    st = useChatStore.getState();
    expect(st.items[0]).toMatchObject({ kind: "assistant", isStreaming: false, stopReason: "toolUse" });
    expect(st.toolCalls.tc1.args).toEqual({ command: "ls -la" });
    expect(st.streamingMessageId).toBeNull();
  });

  test("工具执行事件与 toolResult 合并至同一 toolCalls，流式中断收口为 error", () => {
    const s = useChatStore.getState();
    s.applyEvent(ev({ type: "message_end", message: asst([{ type: "toolCall", id: "tc-run", name: "bash", arguments: { command: "echo ok" } }], { stopReason: "toolUse", timestamp: 2000 }) }));
    s.applyEvent(ev({ type: "tool_execution_start", toolCallId: "tc-run", toolName: "bash", args: { command: "echo ok" } }));
    expect(useChatStore.getState().toolCalls["tc-run"].status).toBe("running");
    s.applyEvent(ev({ type: "tool_execution_update", toolCallId: "tc-run", toolName: "bash", args: { command: "echo ok" }, partialResult: { content: [{ type: "text", text: "partial..." }], details: {} } }));
    expect(useChatStore.getState().toolCalls["tc-run"].partialResult).toEqual({ content: [{ type: "text", text: "partial..." }], details: {} });
    s.applyEvent(ev({ type: "tool_execution_end", toolCallId: "tc-run", toolName: "bash", result: { content: [{ type: "text", text: "ok\n" }], details: {} }, isError: false, durationMs: 42 }));
    s.applyEvent(ev({ type: "message_end", message: { role: "toolResult", toolCallId: "tc-run", toolName: "bash", content: [{ type: "text", text: "ok\n" }], isError: false, timestamp: 2050, durationMs: 42 } }));
    expect(useChatStore.getState().items).toHaveLength(1);
    expect(useChatStore.getState().toolCalls["tc-run"]).toMatchObject({ id: "tc-run", status: "done", isError: false, durationMs: 42 });

    s.applyEvent(ev({ type: "message_end", message: asst([{ type: "toolCall", id: "tc-abort", name: "bash", arguments: { command: "sleep 99" } }], { stopReason: "aborted", timestamp: 888 }) }));
    expect(useChatStore.getState().toolCalls["tc-abort"]).toMatchObject({ status: "error", isError: true });
  });

  test("审批挂起刷新双向对账、mergeHistory 原地绑定 entryId、溢出缺失 message_start 不重复", () => {
    const s = useChatStore.getState();
    const reply = asst([{ type: "text", text: "我将运行 ls" }, { type: "toolCall", id: "tc-approval", name: "bash", arguments: { command: "ls" } }], { responseId: "resp-1", stopReason: "toolUse", timestamp: 101 });
    s.hydrateEntries([msgEntry("e1", userMsg("检查数据目录", 100)), msgEntry("e2", reply, "e1")]);
    for (const e of [
      ev({ type: "message_start", message: userMsg("检查数据目录", 100) }),
      ev({ type: "message_end", message: userMsg("检查数据目录", 100) }),
      ev({ type: "message_start", message: asst([], { stopReason: "pending", timestamp: 101 }) }),
      upd({ type: "text_delta", contentIndex: 0, delta: "我将运行 ls" }),
      ev({ type: "message_end", message: reply }),
      ev({ type: "tool_execution_start", toolCallId: "tc-approval", toolName: "bash", args: { command: "ls" } }),
    ]) s.applyEvent(e);
    expect(useChatStore.getState().items).toHaveLength(2);
    expect(useChatStore.getState().toolCalls["tc-approval"].status).toBe("running");

    s.reset();
    s.applyEvent(ev({ type: "message_end", message: userMsg("你好", 500) }));
    s.applyEvent(ev({ type: "message_end", message: asst([{ type: "text", text: "你好，请上传影像" }], { timestamp: 501 }) }));
    s.mergeHistory([msgEntry("e10", userMsg("你好", 500)), msgEntry("e11", asst([{ type: "text", text: "你好，请上传影像" }], { timestamp: 501 }), "e10")]);
    expect(useChatStore.getState().items.map((i) => i.entryId)).toEqual(["e10", "e11"]);

    s.reset();
    const longMsg = asst([{ type: "text", text: "完整长回复内容" }, { type: "toolCall", id: "tc-long", name: "bash", arguments: { command: "ls" } }], { stopReason: "toolUse", timestamp: 777 });
    s.hydrateEntries([msgEntry("e-long", longMsg)]);
    s.applyEvent(upd({ type: "text_delta", contentIndex: 0, delta: "尾部片段" }));
    expect(useChatStore.getState().items).toHaveLength(2);
    s.applyEvent(ev({ type: "message_end", message: longMsg }));
    expect(useChatStore.getState().items.map((i) => i.entryId)).toEqual(["e-long"]);
    expect(useChatStore.getState().streamingMessageId).toBeNull();
  });

  test("队列/压缩/重试/错误终止，且 live compaction_end 与 entry_appended 去重不产生双气泡", () => {
    const s = useChatStore.getState();
    s.applyEvent(ev({ type: "queue_update", steering: ["优先查看波段数"], followUp: ["再导出报告"] }));
    expect(useChatStore.getState().queue).toEqual({ steering: ["优先查看波段数"], followUp: ["再导出报告"] });

    s.applyEvent(ev({ type: "compaction_start", reason: "manual" }));
    expect(useChatStore.getState().isCompacting).toBe(true);
    s.applyEvent(ev({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result: { summary: "已压缩早期上下文", firstKeptEntryId: "e5", tokensBefore: 12000 } }));
    expect(useChatStore.getState().isCompacting).toBe(false);
    // 紧接着服务端广播持久化 compaction 条目，必须原地绑定 entryId 而不是再追加一个重复气泡
    s.applyEvent(ev({ type: "entry_appended", entry: { type: "compaction", id: "cmp-1", parentId: "e5", timestamp: "2026-11-26T12:00:00Z", summary: "已压缩早期上下文", firstKeptEntryId: "e5", tokensBefore: 12000 } }));
    const notices = useChatStore.getState().items.filter((i) => i.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0].entryId).toBe("cmp-1");

    s.applyEvent(ev({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "429" }));
    expect(useChatStore.getState().retryNotice).toContain("1/3");
    s.applyEvent(ev({ type: "auto_retry_end", success: true, attempt: 1 }));
    expect(useChatStore.getState().retryNotice).toBeNull();

    s.applyEvent(ev({ type: "message_end", message: asst([{ type: "text", text: "部分输出" }], { stopReason: "error", errorMessage: "上游模型超时", timestamp: 900 }) }));
    expect(useChatStore.getState().items.at(-1)).toMatchObject({ kind: "assistant", stopReason: "error", errorMessage: "上游模型超时" });
  });

  test("enqueueEvent rAF 批处理 100 帧仅触发 1 次 store 提交，延迟 JSON.parse；长前缀用户消息不碰撞；clearStreamingDraft 清理断线半成品", () => {
    const s = useChatStore.getState();
    const parseSpy = vi.spyOn(JSON, "parse");
    const rafCbs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { rafCbs.push(cb); return 1; });

    let commits = 0;
    const unsub = useChatStore.subscribe(() => { commits += 1; });
    s.applyEvent(ev({ type: "message_start", message: asst([], { stopReason: "pending" }) }));
    s.applyEvent(upd({ type: "toolcall_start", contentIndex: 1, id: "tc-batch", toolName: "bash" }));
    commits = 0;
    parseSpy.mockClear();

    for (let i = 0; i < 100; i++) {
      s.enqueueEvent(upd({ type: "text_delta", contentIndex: 0, delta: "a" }));
      s.enqueueEvent(upd({ type: "toolcall_delta", contentIndex: 1, delta: i === 0 ? '{"k":"' : i === 99 ? '"}' : "x" }));
    }
    expect(commits).toBe(0);
    expect(parseSpy).not.toHaveBeenCalled();

    rafCbs.shift()?.(16);
    expect(commits).toBe(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().items[0]).toMatchObject({ blocks: [{ type: "text", text: "a".repeat(100) }, { type: "toolCall", toolCallId: "tc-batch" }] });
    expect(useChatStore.getState().toolCalls["tc-batch"].args).toEqual({ k: "x".repeat(98) });

    // 断线清理半成品后，重放相同前缀不会拼接双份
    s.clearStreamingDraft();
    expect(useChatStore.getState().streamingMessageId).toBeNull();
    expect(useChatStore.getState().items).toHaveLength(0);
    s.applyEvent(upd({ type: "text_delta", contentIndex: 0, delta: "重放片段" }));
    expect(useChatStore.getState().items[0]).toMatchObject({ blocks: [{ type: "text", text: "重放片段" }] });

    // 同时间戳且前 130 字相同但结尾不同的两条用户消息不碰撞
    const prefix = "遥感影像分析任务说明".repeat(14);
    s.applyEvent(ev({ type: "message_end", message: userMsg(`${prefix}-A`, 555) }));
    s.applyEvent(ev({ type: "message_end", message: userMsg(`${prefix}-B`, 555) }));
    expect(useChatStore.getState().items.filter((i) => i.kind === "user")).toHaveLength(2);

    unsub();
    rafSpy.mockRestore();
    parseSpy.mockRestore();
  });

  test("历史跨轮次悬空 toolCall 自动收口为 interrupted，settleToolCalls 与 agent_settled 收口未闭合工具与流式态", () => {
    const s = useChatStore.getState();
    // 1. 第一轮工具调用缺少 toolResult，但已有第二轮 user/assistant：第一轮悬空工具自动收口，最新一轮保持 running
    s.hydrateEntries([
      msgEntry("u1", userMsg("分析上海影像", 100)),
      msgEntry("a1", asst([
        { type: "toolCall", id: "tc-done", name: "geo_inspect", arguments: { asset: "a20" } },
        { type: "toolCall", id: "tc-hung", name: "geo_band_stats", arguments: { asset: "a20" } },
      ], { stopReason: "toolUse", timestamp: 101 }), "u1"),
      msgEntry("tr1", { role: "toolResult", toolCallId: "tc-done", toolName: "geo_inspect", content: [{ type: "text", text: "{}" }], isError: false, timestamp: 102 }, "a1"),
      msgEntry("u2", userMsg("继续", 200), "tr1"),
      msgEntry("a2", asst([{ type: "toolCall", id: "tc-latest", name: "geo_view", arguments: { asset: "a20" } }], { stopReason: "toolUse", timestamp: 201 }), "u2"),
    ]);
    expect(useChatStore.getState().toolCalls["tc-done"].status).toBe("done");
    expect(useChatStore.getState().toolCalls["tc-hung"].status).toBe("interrupted");
    expect(useChatStore.getState().toolCalls["tc-latest"].status).toBe("running");

    // 2. settleToolCalls 仅收口 running/streaming_args，不改动 done/error
    s.settleToolCalls();
    expect(useChatStore.getState().toolCalls["tc-done"].status).toBe("done");
    expect(useChatStore.getState().toolCalls["tc-hung"].status).toBe("interrupted");
    expect(useChatStore.getState().toolCalls["tc-latest"].status).toBe("interrupted");

    // 3. agent_settled 收口残留未闭合工具并将仍处于流式态的助手消息置为 false
    s.reset();
    s.applyEvent(ev({ type: "message_start", message: asst([], { stopReason: "pending", timestamp: 300 }) }));
    s.applyEvent(upd({ type: "toolcall_start", contentIndex: 0, id: "tc-stream", toolName: "geo_band_stats" }));
    s.applyEvent(ev({ type: "tool_execution_start", toolCallId: "tc-exec", toolName: "geo_view", args: { asset: "a30" } }));
    s.applyEvent(ev({ type: "agent_settled" }));
    expect(useChatStore.getState().items[0]).toMatchObject({ kind: "assistant", isStreaming: false });
    expect(useChatStore.getState().toolCalls["tc-stream"].status).toBe("interrupted");
    expect(useChatStore.getState().toolCalls["tc-exec"].status).toBe("interrupted");
  });

  test("回放上一轮 agent_settled 只结算该轮工具，保留历史已加载的下一轮待执行工具", () => {
    const s = useChatStore.getState();
    const previous = asst([{ type: "toolCall", id: "tc-prev", name: "geo_band_stats", arguments: {} }], { stopReason: "toolUse", timestamp: 101 });
    const current = asst([{ type: "toolCall", id: "tc-current", name: "geo_view", arguments: {} }], { stopReason: "toolUse", timestamp: 201 });
    s.hydrateEntries([msgEntry("a1", previous), msgEntry("a2", current, "a1")]);

    s.enqueueEvent(ev({ type: "tool_execution_update", toolCallId: "tc-prev", toolName: "geo_band_stats", partialResult: "部分统计结果" }));
    expect(useChatStore.getState().toolCalls["tc-prev"].status).toBe("running");
    s.enqueueEvent({ type: "agent_settled", aborted: true });
    expect(useChatStore.getState().toolCalls["tc-prev"]).toMatchObject({ status: "interrupted", partialResult: "部分统计结果" });
    expect(useChatStore.getState().toolCalls["tc-current"].status).toBe("running");

    s.enqueueEvent(ev({ type: "message_end", message: current }));
    s.enqueueEvent({ type: "agent_settled", aborted: true });
    expect(useChatStore.getState().toolCalls["tc-current"].status).toBe("interrupted");
  });
});

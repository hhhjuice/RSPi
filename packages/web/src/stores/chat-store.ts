import type { JsonAgentSessionEvent, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";

export interface ImageAttachment { data: string; mimeType: string; }
export interface ToolCallState {
  id: string; name: string; args: Record<string, unknown>; argsText: string;
  status: "streaming_args" | "running" | "done" | "error" | "interrupted";
  partialResult?: unknown; result?: unknown; isError?: boolean; durationMs?: number; parentToolCallId?: string;
}
export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean }
  | { type: "toolCall"; toolCallId: string };
export interface UserChatItem { id: string; kind: "user"; entryId?: string; timestamp: number; text: string; images: ImageAttachment[]; }
export interface AssistantChatItem {
  id: string; kind: "assistant"; entryId?: string; timestamp: number; blocks: AssistantBlock[];
  model?: string; provider?: string; stopReason?: string; errorMessage?: string; isStreaming: boolean;
}
export interface SystemNoticeItem { id: string; kind: "notice"; entryId?: string; timestamp: number; title: string; text: string; tone: "info" | "warning" | "error"; }
export type ChatItem = UserChatItem | AssistantChatItem | SystemNoticeItem;

interface InternalChatState {
  items: ChatItem[]; toolCalls: Record<string, ToolCallState>; streamingMessageId: string | null;
  turnToolCallIds: ReadonlySet<string>;
  streamingSlotBlocks: Record<number, AssistantBlock>; replayingPersistedId: string | null;
  queue: { steering: string[]; followUp: string[] }; isCompacting: boolean; retryNotice: string | null;
  knownEntryIds: Record<string, true>; keyToItemId: Record<string, string>; nextLocalId: number;
}
export interface ChatStoreState {
  items: ChatItem[]; toolCalls: Record<string, ToolCallState>; streamingMessageId: string | null;
  queue: { steering: string[]; followUp: string[] }; isCompacting: boolean; retryNotice: string | null;
  reset(): void; hydrateEntries(entries: readonly SessionEntry[], leafId?: string | null): void;
  mergeHistory(entries: readonly SessionEntry[], leafId?: string | null): void;
  mergeCustomNotices(entries: readonly SessionEntry[]): void;
  applyEvent(event: JsonAgentSessionEvent): void; enqueueEvent(event: JsonAgentSessionEvent): void;
  flushDeltas(): void; clearStreamingDraft(): void; settleToolCalls(): void;
}

type RawRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is RawRecord => v !== null && typeof v === "object" && !Array.isArray(v);
const parseTs = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : Date.now();
const tryParseObj = (raw: string) => { try { const p: unknown = JSON.parse(raw); return isRecord(p) ? p : undefined; } catch { return undefined; } };
const orderedSlots = (slots: Record<number, AssistantBlock>) => Object.keys(slots).map(Number).sort((a, b) => a - b).map((i) => slots[i]);

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

function extractUserContent(content: unknown): { text: string; images: ImageAttachment[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const texts: string[] = [], images: ImageAttachment[] = [];
  for (const p of content) {
    if (!isRecord(p)) continue;
    if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
    else if (p.type === "image" && typeof p.data === "string" && typeof p.mimeType === "string") images.push({ data: p.data, mimeType: p.mimeType });
  }
  return { text: texts.join("\n"), images };
}

function extractKeys(msg: RawRecord): string[] {
  const ts = typeof msg.timestamp === "number" ? msg.timestamp : undefined;
  if (msg.role === "user") {
    const { text, images } = extractUserContent(msg.content);
    return ts !== undefined ? [`user:${ts}:${text.length}:${fnv1a(text)}:${images.length}`] : [];
  }
  if (msg.role === "assistant") {
    const keys: string[] = [];
    if (typeof msg.responseId === "string" && msg.responseId) keys.push(`assistant:resp:${msg.responseId}`);
    if (ts !== undefined) keys.push(`assistant:ts:${ts}`);
    if (Array.isArray(msg.content)) for (const b of msg.content) if (isRecord(b) && b.type === "toolCall" && typeof b.id === "string") keys.push(`assistant:tc:${b.id}`);
    return keys;
  }
  return msg.role === "bashExecution" && ts !== undefined ? [`bash:${ts}:${String(msg.command ?? "")}`] : [];
}

function patchTool(map: Record<string, ToolCallState>, id: string, patch: Partial<ToolCallState>): Record<string, ToolCallState> {
  const p = map[id];
  return {
    ...map,
    [id]: {
      id, name: patch.name ?? p?.name ?? "tool", args: patch.args ?? p?.args ?? {},
      argsText: patch.argsText !== undefined ? patch.argsText : (p?.argsText ?? ""),
      status: patch.status ?? p?.status ?? "streaming_args",
      partialResult: patch.partialResult !== undefined ? patch.partialResult : p?.partialResult,
      result: patch.result !== undefined ? patch.result : p?.result,
      isError: "isError" in patch ? patch.isError : p?.isError,
      durationMs: patch.durationMs ?? p?.durationMs,
      parentToolCallId: patch.parentToolCallId ?? p?.parentToolCallId,
    },
  };
}

const isPendingTool = (tc: ToolCallState) => tc.status === "running" || tc.status === "streaming_args";
const trackTurnToolCall = (ids: ReadonlySet<string>, id: string) => ids.has(id) ? ids : new Set(ids).add(id);

function trackAssistantToolCalls(s: InternalChatState, message: RawRecord): InternalChatState {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return s;
  let turnToolCallIds = s.turnToolCallIds;
  for (const block of message.content) {
    if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") {
      turnToolCallIds = trackTurnToolCall(turnToolCallIds, block.id);
    }
  }
  return turnToolCallIds === s.turnToolCallIds ? s : { ...s, turnToolCallIds };
}

function settleToolCallsMap(toolCalls: Record<string, ToolCallState>, targetIds?: ReadonlySet<string>): Record<string, ToolCallState> {
  let next: Record<string, ToolCallState> | null = null;
  for (const id of targetIds ?? Object.keys(toolCalls)) {
    const tc = toolCalls[id];
    if (!tc || !isPendingTool(tc)) continue;
    next ??= { ...toolCalls };
    next[id] = { ...tc, status: "interrupted" };
  }
  return next ?? toolCalls;
}

function settleSupersededToolCalls(items: readonly ChatItem[], toolCalls: Record<string, ToolCallState>): Record<string, ToolCallState> {
  let lastTurn = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user" || items[i].kind === "assistant") { lastTurn = i; break; }
  }
  if (lastTurn <= 0) return toolCalls;
  const superseded = new Set<string>();
  for (let i = 0; i < lastTurn; i++) {
    const it = items[i];
    if (it.kind === "assistant") for (const b of it.blocks) if (b.type === "toolCall") superseded.add(b.toolCallId);
  }
  return superseded.size ? settleToolCallsMap(toolCalls, superseded) : toolCalls;
}

function parseBlocks(content: unknown, toolCalls: Record<string, ToolCallState>, stopReason: unknown) {
  const blocks: AssistantBlock[] = [];
  let tc = toolCalls;
  if (!Array.isArray(content)) return { blocks, nextToolCalls: tc };
  const aborted = stopReason === "error" || stopReason === "aborted" || stopReason === "length";
  for (const b of content) {
    if (!isRecord(b)) continue;
    if (b.type === "text" && typeof b.text === "string") blocks.push({ type: "text", text: b.text });
    else if (b.type === "thinking" && typeof b.thinking === "string") blocks.push({ type: "thinking", thinking: b.thinking, ...(b.redacted === true ? { redacted: true } : {}) });
    else if (b.type === "toolCall" && typeof b.id === "string") {
      const prev = tc[b.id], args = isRecord(b.arguments) ? b.arguments : {};
      const status: ToolCallState["status"] = prev && prev.status !== "streaming_args" ? prev.status : stopReason === "toolUse" ? "running" : aborted ? "error" : "streaming_args";
      tc = patchTool(tc, b.id, { name: typeof b.name === "string" ? b.name : "tool", args, argsText: prev?.argsText || JSON.stringify(args), status, isError: prev?.isError ?? (aborted && status === "error" ? true : undefined) });
      blocks.push({ type: "toolCall", toolCallId: b.id });
    }
  }
  return { blocks, nextToolCalls: tc };
}

const emptyState = (): InternalChatState => ({
  items: [], toolCalls: {}, streamingMessageId: null, streamingSlotBlocks: {}, replayingPersistedId: null,
  turnToolCallIds: new Set(),
  queue: { steering: [], followUp: [] }, isCompacting: false, retryNotice: null, knownEntryIds: {}, keyToItemId: {}, nextLocalId: 1,
});

function appendNotice(s: InternalChatState, n: Omit<SystemNoticeItem, "id" | "kind">, sorted = false): InternalChatState {
  const item: SystemNoticeItem = { id: n.entryId ? `entry-${n.entryId}` : `msg-${s.nextLocalId}`, kind: "notice", ...n };
  const items = [...s.items];
  const i = sorted ? items.findIndex((x) => x.timestamp > item.timestamp) : -1;
  items.splice(i < 0 ? items.length : i, 0, item);
  return { ...s, items, nextLocalId: n.entryId ? s.nextLocalId : s.nextLocalId + 1 };
}

function upsertMessage(s: InternalChatState, msg: RawRecord, opt: { entryId?: string; isStreaming: boolean; phase: "history" | "start" | "end" }): InternalChatState {
  const role = msg.role;
  if (role === "system" || role === "custom") return s;
  if (role === "toolResult") {
    const id = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
    if (!id) return s;
    const isError = msg.isError === true, prev = s.toolCalls[id];
    const payload = { content: Array.isArray(msg.content) ? msg.content : [], ...(msg.details !== undefined ? { details: msg.details } : {}), ...(msg.structuredContent !== undefined ? { structuredContent: msg.structuredContent } : {}) };
    return { ...s, toolCalls: patchTool(s.toolCalls, id, { name: prev?.name ?? (typeof msg.toolName === "string" ? msg.toolName : "tool"), status: isError ? "error" : "done", result: prev?.result ?? payload, isError, durationMs: typeof msg.durationMs === "number" ? msg.durationMs : prev?.durationMs }) };
  }

  const keys = extractKeys(msg);
  let matched = keys.map((k) => s.keyToItemId[k]).find(Boolean);
  if (!matched && role === "assistant" && opt.phase === "end" && s.streamingMessageId) matched = s.streamingMessageId;
  const ts = parseTs(msg.timestamp), nextKeys = { ...s.keyToItemId };
  const reg = (id: string) => { for (const k of keys) nextKeys[k] = id; };

  if (role === "user") {
    const { text, images } = extractUserContent(msg.content);
    if (matched) {
      reg(matched);
      return { ...s, keyToItemId: nextKeys, items: s.items.map((x) => x.id === matched && x.kind === "user" ? { ...x, entryId: opt.entryId ?? x.entryId, text: text || x.text, images: images.length ? images : x.images } : x) };
    }
    const id = opt.entryId ? `entry-${opt.entryId}` : `msg-${s.nextLocalId}`;
    reg(id);
    return { ...s, items: [...s.items, { id, kind: "user", entryId: opt.entryId, timestamp: ts, text, images }], keyToItemId: nextKeys, nextLocalId: opt.entryId ? s.nextLocalId : s.nextLocalId + 1 };
  }

  if (role === "assistant") {
    const ex = matched ? s.items.find((x): x is AssistantChatItem => x.id === matched && x.kind === "assistant") : undefined;
    if (opt.phase === "start" && ex?.entryId && !ex.isStreaming) {
      reg(ex.id);
      return { ...s, keyToItemId: nextKeys, streamingMessageId: ex.id, replayingPersistedId: ex.id, streamingSlotBlocks: {} };
    }
    const { blocks, nextToolCalls } = parseBlocks(msg.content, s.toolCalls, msg.stopReason);
    const base = {
      entryId: opt.entryId ?? ex?.entryId, timestamp: ts,
      model: typeof msg.model === "string" ? msg.model : ex?.model,
      provider: typeof msg.provider === "string" ? msg.provider : ex?.provider,
      stopReason: typeof msg.stopReason === "string" ? msg.stopReason : ex?.stopReason,
      errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
      isStreaming: opt.isStreaming,
    };
    const slots: Record<number, AssistantBlock> = {};
    blocks.forEach((b, i) => { slots[i] = b; });
    if (ex) {
      const merged = opt.phase === "start" && !blocks.length && ex.blocks.length ? ex.blocks : blocks;
      const orphan = opt.phase === "end" && s.streamingMessageId && s.streamingMessageId !== ex.id ? s.streamingMessageId : null;
      reg(ex.id);
      return {
        ...s, toolCalls: nextToolCalls, keyToItemId: nextKeys,
        items: s.items.filter((x) => !(orphan && x.id === orphan && !x.entryId)).map((x) => (x.id === ex.id ? { ...ex, ...base, blocks: merged } : x)),
        streamingMessageId: opt.isStreaming ? ex.id : null,
        replayingPersistedId: opt.isStreaming ? s.replayingPersistedId : null,
        streamingSlotBlocks: opt.isStreaming ? (opt.phase === "start" ? slots : s.streamingSlotBlocks) : {},
      };
    }
    const id = opt.entryId ? `entry-${opt.entryId}` : `msg-${s.nextLocalId}`;
    reg(id);
    return {
      ...s, items: [...s.items, { id, kind: "assistant", blocks, ...base }], toolCalls: nextToolCalls, keyToItemId: nextKeys,
      nextLocalId: opt.entryId ? s.nextLocalId : s.nextLocalId + 1,
      streamingMessageId: opt.isStreaming ? id : null, replayingPersistedId: null, streamingSlotBlocks: opt.isStreaming ? slots : {},
    };
  }

  if (role === "bashExecution") {
    const cmd = typeof msg.command === "string" ? msg.command : "", out = typeof msg.output === "string" ? msg.output : "";
    const code = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
    if (matched) { reg(matched); return { ...s, keyToItemId: nextKeys, items: s.items.map((x) => (x.id === matched && x.kind === "notice" ? { ...x, entryId: opt.entryId ?? x.entryId } : x)) }; }
    const id = opt.entryId ? `entry-${opt.entryId}` : `msg-${s.nextLocalId}`;
    reg(id);
    return appendNotice({ ...s, keyToItemId: nextKeys }, { entryId: opt.entryId, timestamp: ts, title: `$ ${cmd}`, text: out || (code !== undefined ? `退出码 ${code}` : ""), tone: code && code !== 0 ? "warning" : "info" });
  }
  return s;
}

function ingestEntries(base: InternalChatState, entries: readonly SessionEntry[], noticesOnly = false): InternalChatState {
  let s = base;
  for (const e of entries) {
    if (s.knownEntryIds[e.id]) continue;
    const cm = e.type === "custom_message" ? e : e.type === "message" && e.message?.role === "custom" ? e.message : null;
    const notice = cm?.display ? { entryId: e.id, timestamp: parseTs(e.timestamp), title: cm.customType, text: extractUserContent(cm.content).text, tone: "info" as const } : null;
    if (noticesOnly && !notice) continue;
    s = { ...s, knownEntryIds: { ...s.knownEntryIds, [e.id]: true } };
    if (notice) s = appendNotice(s, notice, noticesOnly);
    else if (e.type === "message" && isRecord(e.message)) s = upsertMessage(s, e.message, { entryId: e.id, isStreaming: false, phase: "history" });
    else if (e.type === "compaction") {
      const dup = s.items.findIndex((x) => x.kind === "notice" && !x.entryId && x.title === "上下文已压缩" && x.text === e.summary);
      if (dup >= 0) { const items = s.items.slice(); items[dup] = { ...items[dup], entryId: e.id }; s = { ...s, items }; }
      else s = appendNotice(s, { entryId: e.id, timestamp: parseTs(e.timestamp), title: "上下文已压缩", text: e.summary, tone: "info" });
    } else if (e.type === "branch_summary") {
      s = appendNotice(s, { entryId: e.id, timestamp: parseTs(e.timestamp), title: "分支摘要", text: e.summary, tone: "info" });
    }
  }
  if (!noticesOnly) {
    const toolCalls = settleSupersededToolCalls(s.items, s.toolCalls);
    if (toolCalls !== s.toolCalls) s = { ...s, toolCalls };
  }
  return s;
}

function applyUpdates(state: InternalChatState, batch: readonly RawRecord[]): InternalChatState {
  if (!batch.length || (state.replayingPersistedId && state.streamingMessageId === state.replayingPersistedId)) return state;
  let w = state, targetId = w.streamingMessageId, slots = { ...w.streamingSlotBlocks }, tc = w.toolCalls, keyMap = w.keyToItemId, changed = false;
  let turnToolCallIds = w.turnToolCallIds;
  const dirtyTc = new Set<string>();
  const ensure = () => {
    if (targetId) return targetId;
    const id = `msg-${w.nextLocalId}`;
    w = { ...w, items: [...w.items, { id, kind: "assistant", timestamp: Date.now(), blocks: [], isStreaming: true }], streamingMessageId: id, streamingSlotBlocks: {}, nextLocalId: w.nextLocalId + 1 };
    slots = {}; return (targetId = id);
  };
  const setTextSlot = (idx: number, kind: "text" | "thinking", val: string, append: boolean) => {
    ensure();
    const cur = slots[idx];
    const prev = cur?.type === kind ? (kind === "text" ? (cur as { text: string }).text : (cur as { thinking: string }).thinking) : "";
    slots[idx] = kind === "text" ? { type: "text", text: append ? prev + val : val } : { type: "thinking", thinking: append ? prev + val : val };
    changed = true;
  };

  for (const ev of batch) {
    const t = ev.type, idx = typeof ev.contentIndex === "number" ? ev.contentIndex : 0;
    if (t === "text_start") { ensure(); if (!slots[idx]) slots[idx] = { type: "text", text: "" }; changed = true; }
    else if (t === "text_delta" && typeof ev.delta === "string") setTextSlot(idx, "text", ev.delta, true);
    else if (t === "text_end" && typeof ev.content === "string") setTextSlot(idx, "text", ev.content, false);
    else if (t === "thinking_start") { ensure(); if (!slots[idx]) slots[idx] = { type: "thinking", thinking: "" }; changed = true; }
    else if (t === "thinking_delta" && typeof ev.delta === "string") setTextSlot(idx, "thinking", ev.delta, true);
    else if (t === "thinking_end" && typeof ev.content === "string") setTextSlot(idx, "thinking", ev.content, false);
    else if (t === "toolcall_start") {
      const tid = ensure(), id = typeof ev.id === "string" ? ev.id : `tc-${idx}`;
      turnToolCallIds = trackTurnToolCall(turnToolCallIds, id);
      tc = patchTool(tc, id, { name: typeof ev.toolName === "string" ? ev.toolName : "tool", status: tc[id]?.status ?? "streaming_args" });
      slots[idx] = { type: "toolCall", toolCallId: id }; keyMap = { ...keyMap, [`assistant:tc:${id}`]: tid }; changed = true;
    } else if (t === "toolcall_delta" && typeof ev.delta === "string") {
      ensure();
      const sl = slots[idx];
      if (sl?.type === "toolCall" && tc[sl.toolCallId]) {
        tc = { ...tc, [sl.toolCallId]: { ...tc[sl.toolCallId], argsText: tc[sl.toolCallId].argsText + ev.delta } };
        dirtyTc.add(sl.toolCallId); changed = true;
      }
    } else if (t === "toolcall_end" && isRecord(ev.toolCall) && typeof ev.toolCall.id === "string") {
      const tid = ensure(), raw = ev.toolCall, id = raw.id as string, prev = tc[id];
      turnToolCallIds = trackTurnToolCall(turnToolCallIds, id);
      const args = isRecord(raw.arguments) ? raw.arguments : (prev?.args ?? {});
      tc = patchTool(tc, id, { name: typeof raw.name === "string" ? raw.name : (prev?.name ?? "tool"), args, argsText: prev?.argsText || JSON.stringify(args), status: prev && prev.status !== "streaming_args" ? prev.status : "streaming_args" });
      dirtyTc.delete(id); slots[idx] = { type: "toolCall", toolCallId: id }; keyMap = { ...keyMap, [`assistant:tc:${id}`]: tid }; changed = true;
    }
  }
  if (!changed || !targetId) return w;
  for (const id of dirtyTc) {
    if (tc[id]?.argsText.trimEnd().endsWith("}")) { const parsed = tryParseObj(tc[id].argsText); if (parsed) tc = { ...tc, [id]: { ...tc[id], args: parsed } }; }
  }
  const blocks = orderedSlots(slots);
  return { ...w, items: w.items.map((x) => (x.id === targetId && x.kind === "assistant" ? { ...x, blocks, isStreaming: true } : x)), toolCalls: tc, turnToolCallIds, keyToItemId: keyMap, streamingSlotBlocks: slots };
}

function reduceEvent(s: InternalChatState, ev: JsonAgentSessionEvent): InternalChatState {
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!isRecord(ev.message)) return s;
      const message = ev.message as RawRecord, start = ev.type === "message_start";
      return upsertMessage(trackAssistantToolCalls(s, message), message, { isStreaming: start && message.role === "assistant", phase: start ? "start" : "end" });
    }
    case "message_update": return isRecord(ev.assistantMessageEvent) ? applyUpdates(s, [ev.assistantMessageEvent as RawRecord]) : s;
    case "tool_execution_start":
    case "tool_execution_update": {
      const args = isRecord(ev.args) ? ev.args : (s.toolCalls[ev.toolCallId]?.args ?? {});
      return {
        ...s, turnToolCallIds: trackTurnToolCall(s.turnToolCallIds, ev.toolCallId), toolCalls: patchTool(s.toolCalls, ev.toolCallId, {
          name: ev.toolName, args, argsText: s.toolCalls[ev.toolCallId]?.argsText || JSON.stringify(args), status: "running",
          ...(ev.type === "tool_execution_start" ? { isError: undefined } : { partialResult: ev.partialResult }),
          parentToolCallId: ev.parentToolCallId,
        }),
      };
    }
    case "tool_execution_end":
      return { ...s, toolCalls: patchTool(s.toolCalls, ev.toolCallId, { name: ev.toolName, status: ev.isError ? "error" : "done", result: ev.result, isError: ev.isError, durationMs: ev.durationMs, parentToolCallId: ev.parentToolCallId }) };
    case "queue_update": return { ...s, queue: { steering: [...ev.steering], followUp: [...ev.followUp] } };
    case "compaction_start": return { ...s, isCompacting: true };
    case "compaction_end": {
      const next = { ...s, isCompacting: false };
      if (!ev.aborted && ev.result?.summary) return appendNotice(next, { timestamp: Date.now(), title: "上下文已压缩", text: ev.result.summary, tone: "info" });
      return ev.errorMessage ? appendNotice(next, { timestamp: Date.now(), title: "上下文压缩失败", text: ev.errorMessage, tone: "warning" }) : next;
    }
    case "auto_retry_start": return { ...s, retryNotice: `正在自动重试 (${ev.attempt}/${ev.maxAttempts})：${ev.errorMessage}` };
    case "auto_retry_end": return { ...s, retryNotice: ev.success ? null : (ev.finalError ? `重试失败：${ev.finalError}` : null) };
    case "agent_settled": {
      const items = s.items.some((x) => x.kind === "assistant" && x.isStreaming)
        ? s.items.map((x) => (x.kind === "assistant" && x.isStreaming ? { ...x, isStreaming: false } : x))
        : s.items;
      // 历史快照可能已包含下一轮，只结算事件流中已确认属于本轮的调用。
      return { ...s, items, toolCalls: settleToolCallsMap(s.toolCalls, s.turnToolCallIds), turnToolCallIds: new Set(), streamingMessageId: null, replayingPersistedId: null, streamingSlotBlocks: {}, retryNotice: null };
    }
    case "entry_appended": return ingestEntries(s, [ev.entry]);
    default: return s;
  }
}

const DELTA_TYPES = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);
let pendingDeltas: RawRecord[] = [], flushHandle: number | ReturnType<typeof setTimeout> | null = null;
const cancelFlush = () => {
  if (flushHandle === null) return;
  if (typeof cancelAnimationFrame === "function" && typeof flushHandle === "number") cancelAnimationFrame(flushHandle);
  else clearTimeout(flushHandle);
  flushHandle = null;
};

export const useChatStore = create<ChatStoreState & InternalChatState>((set) => {
  const flushDeltas = () => {
    cancelFlush();
    if (!pendingDeltas.length) return;
    const batch = pendingDeltas; pendingDeltas = [];
    set((s) => applyUpdates(s, batch));
  };
  return {
    ...emptyState(),
    reset: () => { cancelFlush(); pendingDeltas = []; set(emptyState()); },
    hydrateEntries: (entries) => { cancelFlush(); pendingDeltas = []; set(() => ingestEntries(emptyState(), entries)); },
    mergeHistory: (entries) => { flushDeltas(); set((s) => ingestEntries(s, entries)); },
    mergeCustomNotices: (entries) => set((s) => ingestEntries(s, entries, true)),
    applyEvent: (ev) => { flushDeltas(); set((s) => reduceEvent(s, ev)); },
    enqueueEvent(ev) {
      const aev = ev.type === "message_update" && isRecord(ev.assistantMessageEvent) ? (ev.assistantMessageEvent as RawRecord) : null;
      if (aev && typeof aev.type === "string" && DELTA_TYPES.has(aev.type)) {
        pendingDeltas.push(aev);
        if (flushHandle === null) flushHandle = typeof requestAnimationFrame === "function" ? requestAnimationFrame(flushDeltas) : setTimeout(flushDeltas, 16);
        return;
      }
      const batch = pendingDeltas.length ? pendingDeltas : null;
      if (batch) { cancelFlush(); pendingDeltas = []; }
      set((s) => reduceEvent(batch ? applyUpdates(s, batch) : s, ev));
    },
    flushDeltas,
    clearStreamingDraft: () => {
      cancelFlush(); pendingDeltas = [];
      set((s) => {
        if (!s.streamingMessageId) return s;
        if (s.replayingPersistedId) return { streamingMessageId: null, replayingPersistedId: null, streamingSlotBlocks: {} };
        const drop = s.items.find((i) => i.id === s.streamingMessageId && !i.entryId);
        if (!drop) return { streamingMessageId: null, streamingSlotBlocks: {} };
        const dropTc = new Set(drop.kind === "assistant" ? drop.blocks.flatMap((b) => (b.type === "toolCall" ? [b.toolCallId] : [])) : []);
        const toolCalls = dropTc.size ? Object.fromEntries(Object.entries(s.toolCalls).filter(([id, tc]) => !(dropTc.has(id) && tc.status === "streaming_args"))) : s.toolCalls;
        const keyToItemId = Object.fromEntries(Object.entries(s.keyToItemId).filter(([, v]) => v !== drop.id));
        return { items: s.items.filter((i) => i.id !== drop.id), toolCalls, keyToItemId, streamingMessageId: null, streamingSlotBlocks: {} };
      });
    },
    settleToolCalls: () => {
      flushDeltas();
      set((s) => {
        const toolCalls = settleToolCallsMap(s.toolCalls);
        return toolCalls === s.toolCalls && !s.turnToolCallIds.size ? s : { toolCalls, turnToolCallIds: new Set() };
      });
    },
  };
});

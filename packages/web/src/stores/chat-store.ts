import type { JsonAgentSessionEvent, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";

export interface ImageAttachment {
  data: string;
  mimeType: string;
}

export interface ToolCallState {
  id: string;
  name: string;
  args: Record<string, unknown>;
  argsText: string;
  status: "streaming_args" | "running" | "done" | "error";
  partialResult?: unknown;
  result?: unknown;
  isError?: boolean;
  durationMs?: number;
  parentToolCallId?: string;
}

export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; redacted?: boolean }
  | { type: "toolCall"; toolCallId: string };

export interface UserChatItem {
  id: string;
  kind: "user";
  entryId?: string;
  timestamp: number;
  text: string;
  images: ImageAttachment[];
}

export interface AssistantChatItem {
  id: string;
  kind: "assistant";
  entryId?: string;
  timestamp: number;
  blocks: AssistantBlock[];
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  isStreaming: boolean;
}

export interface SystemNoticeItem {
  id: string;
  kind: "notice";
  entryId?: string;
  timestamp: number;
  title: string;
  text: string;
  tone: "info" | "warning" | "error";
}

export type ChatItem = UserChatItem | AssistantChatItem | SystemNoticeItem;

interface InternalChatState {
  items: ChatItem[];
  toolCalls: Record<string, ToolCallState>;
  streamingMessageId: string | null;
  streamingSlotBlocks: Record<number, AssistantBlock>;
  replayingPersistedId: string | null;
  queue: { steering: string[]; followUp: string[] };
  isCompacting: boolean;
  retryNotice: string | null;
  knownEntryIds: Record<string, true>;
  keyToItemId: Record<string, string>;
  nextLocalId: number;
}

export interface ChatStoreState {
  items: ChatItem[];
  toolCalls: Record<string, ToolCallState>;
  streamingMessageId: string | null;
  queue: { steering: string[]; followUp: string[] };
  isCompacting: boolean;
  retryNotice: string | null;
  reset(): void;
  hydrateEntries(entries: readonly SessionEntry[], leafId?: string | null): void;
  mergeHistory(entries: readonly SessionEntry[], leafId?: string | null): void;
  applyEvent(event: JsonAgentSessionEvent): void;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractUserContent(content: unknown): { text: string; images: ImageAttachment[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const texts: string[] = [];
  const images: ImageAttachment[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (
      part.type === "image" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string"
    ) {
      images.push({ data: part.data, mimeType: part.mimeType });
    }
  }
  return { text: texts.join("\n"), images };
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function extractMessageKeys(message: RawRecord): string[] {
  const role = message.role;
  const ts = typeof message.timestamp === "number" ? message.timestamp : undefined;
  if (role === "user") {
    const { text, images } = extractUserContent(message.content);
    return ts !== undefined ? [`user:${ts}:${text.slice(0, 120)}:${images.length}`] : [];
  }
  if (role === "assistant") {
    const keys: string[] = [];
    if (typeof message.responseId === "string" && message.responseId) {
      keys.push(`assistant:resp:${message.responseId}`);
    }
    if (ts !== undefined) keys.push(`assistant:ts:${ts}`);
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") {
          keys.push(`assistant:tc:${block.id}`);
        }
      }
    }
    return keys;
  }
  if (role === "custom" && ts !== undefined) {
    return [`custom:${ts}:${String(message.customType ?? "")}`];
  }
  if (role === "bashExecution" && ts !== undefined) {
    return [`bash:${ts}:${String(message.command ?? "")}`];
  }
  return [];
}

function findMatchingItemId(keyToItemId: Record<string, string>, keys: string[]): string | undefined {
  for (const key of keys) {
    const existing = keyToItemId[key];
    if (existing) return existing;
  }
  return undefined;
}

function parseAssistantBlocks(
  content: unknown,
  toolCalls: Record<string, ToolCallState>,
  stopReason: unknown,
): { blocks: AssistantBlock[]; nextToolCalls: Record<string, ToolCallState> } {
  const blocks: AssistantBlock[] = [];
  let nextToolCalls = toolCalls;
  if (!Array.isArray(content)) return { blocks, nextToolCalls };
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      blocks.push({
        type: "thinking",
        thinking: block.thinking,
        ...(block.redacted === true ? { redacted: true } : {}),
      });
    } else if (block.type === "toolCall" && typeof block.id === "string") {
      const id = block.id;
      const name = typeof block.name === "string" ? block.name : "tool";
      const args = isRecord(block.arguments) ? block.arguments : {};
      const existing = nextToolCalls[id];
      const abortedOrFailed =
        stopReason === "error" || stopReason === "aborted" || stopReason === "length";
      const defaultStatus: ToolCallState["status"] =
        existing && existing.status !== "streaming_args"
          ? existing.status
          : stopReason === "toolUse"
            ? "running"
            : abortedOrFailed
              ? "error"
              : "streaming_args";
      nextToolCalls = {
        ...nextToolCalls,
        [id]: {
          id,
          name,
          args,
          argsText: existing?.argsText || JSON.stringify(args),
          status: defaultStatus,
          partialResult: existing?.partialResult,
          result: existing?.result,
          isError: existing?.isError ?? (abortedOrFailed && defaultStatus === "error" ? true : undefined),
          durationMs: existing?.durationMs,
          parentToolCallId: existing?.parentToolCallId,
        },
      };
      blocks.push({ type: "toolCall", toolCallId: id });
    }
  }
  return { blocks, nextToolCalls };
}

function applyToolResultMessage(
  message: RawRecord,
  toolCalls: Record<string, ToolCallState>,
): Record<string, ToolCallState> {
  const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  if (!toolCallId) return toolCalls;
  const existing = toolCalls[toolCallId];
  const isError = message.isError === true;
  const resultPayload = {
    content: Array.isArray(message.content) ? message.content : [],
    ...(message.details !== undefined ? { details: message.details } : {}),
  };
  return {
    ...toolCalls,
    [toolCallId]: {
      id: toolCallId,
      name: existing?.name ?? (typeof message.toolName === "string" ? message.toolName : "tool"),
      args: existing?.args ?? {},
      argsText: existing?.argsText ?? "",
      status: isError ? "error" : "done",
      partialResult: existing?.partialResult,
      result: existing?.result ?? resultPayload,
      isError,
      durationMs: typeof message.durationMs === "number" ? message.durationMs : existing?.durationMs,
      parentToolCallId: existing?.parentToolCallId,
    },
  };
}

function orderedSlotBlocks(slots: Record<number, AssistantBlock>): AssistantBlock[] {
  return Object.keys(slots)
    .map(Number)
    .sort((a, b) => a - b)
    .map((index) => slots[index]);
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function createEmptyInternalState(): InternalChatState {
  return {
    items: [],
    toolCalls: {},
    streamingMessageId: null,
    streamingSlotBlocks: {},
    replayingPersistedId: null,
    queue: { steering: [], followUp: [] },
    isCompacting: false,
    retryNotice: null,
    knownEntryIds: {},
    keyToItemId: {},
    nextLocalId: 1,
  };
}

function upsertAgentMessage(
  state: InternalChatState,
  message: RawRecord,
  options: { entryId?: string; isStreaming: boolean; phase: "history" | "start" | "end" },
): InternalChatState {
  const role = message.role;
  if (role === "system") return state;

  if (role === "toolResult") {
    return {
      ...state,
      toolCalls: applyToolResultMessage(message, state.toolCalls),
    };
  }

  const keys = extractMessageKeys(message);
  let matchedId = findMatchingItemId(state.keyToItemId, keys);
  if (!matchedId && role === "assistant" && options.phase === "end" && state.streamingMessageId) {
    matchedId = state.streamingMessageId;
  }

  const timestamp = parseTimestamp(message.timestamp);
  const nextKeyMap = { ...state.keyToItemId };

  if (role === "user") {
    const { text, images } = extractUserContent(message.content);
    if (matchedId) {
      const items = state.items.map((item) =>
        item.id === matchedId && item.kind === "user"
          ? {
              ...item,
              entryId: options.entryId ?? item.entryId,
              text: text || item.text,
              images: images.length ? images : item.images,
            }
          : item,
      );
      for (const key of keys) nextKeyMap[key] = matchedId;
      return { ...state, items, keyToItemId: nextKeyMap };
    }
    const id = options.entryId ? `entry-${options.entryId}` : `msg-${state.nextLocalId}`;
    const item: UserChatItem = {
      id,
      kind: "user",
      entryId: options.entryId,
      timestamp,
      text,
      images,
    };
    for (const key of keys) nextKeyMap[key] = id;
    return {
      ...state,
      items: [...state.items, item],
      keyToItemId: nextKeyMap,
      nextLocalId: options.entryId ? state.nextLocalId : state.nextLocalId + 1,
    };
  }

  if (role === "assistant") {
    const existingItem = matchedId
      ? state.items.find((item): item is AssistantChatItem => item.id === matchedId && item.kind === "assistant")
      : undefined;

    if (options.phase === "start" && existingItem && existingItem.entryId && !existingItem.isStreaming) {
      // 审批挂起刷新时对已持久化且已落盘的助手消息回放 message_start，避免闪烁清空内容
      for (const key of keys) nextKeyMap[key] = existingItem.id;
      return {
        ...state,
        keyToItemId: nextKeyMap,
        streamingMessageId: existingItem.id,
        replayingPersistedId: existingItem.id,
        streamingSlotBlocks: {},
      };
    }

    const { blocks, nextToolCalls } = parseAssistantBlocks(
      message.content,
      state.toolCalls,
      message.stopReason,
    );
    const model = typeof message.model === "string" ? message.model : existingItem?.model;
    const provider = typeof message.provider === "string" ? message.provider : existingItem?.provider;
    const stopReason = typeof message.stopReason === "string" ? message.stopReason : existingItem?.stopReason;
    const errorMessage =
      typeof message.errorMessage === "string" ? message.errorMessage : undefined;

    if (existingItem) {
      const mergedBlocks =
        options.phase === "start" && blocks.length === 0 && existingItem.blocks.length > 0
          ? existingItem.blocks
          : blocks;
      const updated: AssistantChatItem = {
        ...existingItem,
        entryId: options.entryId ?? existingItem.entryId,
        timestamp,
        blocks: mergedBlocks,
        model,
        provider,
        stopReason,
        errorMessage,
        isStreaming: options.isStreaming,
      };
      const orphanStreamingId =
        options.phase === "end" &&
        state.streamingMessageId &&
        state.streamingMessageId !== existingItem.id
          ? state.streamingMessageId
          : null;
      const items = state.items
        .filter((item) => !(orphanStreamingId && item.id === orphanStreamingId && !item.entryId))
        .map((item) => (item.id === existingItem.id ? updated : item));
      for (const key of keys) nextKeyMap[key] = existingItem.id;
      return {
        ...state,
        items,
        toolCalls: nextToolCalls,
        keyToItemId: nextKeyMap,
        streamingMessageId: options.isStreaming ? existingItem.id : null,
        replayingPersistedId: options.isStreaming ? state.replayingPersistedId : null,
        streamingSlotBlocks: options.isStreaming ? state.streamingSlotBlocks : {},
      };
    }

    const id = options.entryId ? `entry-${options.entryId}` : `msg-${state.nextLocalId}`;
    const created: AssistantChatItem = {
      id,
      kind: "assistant",
      entryId: options.entryId,
      timestamp,
      blocks,
      model,
      provider,
      stopReason,
      errorMessage,
      isStreaming: options.isStreaming,
    };
    for (const key of keys) nextKeyMap[key] = id;
    const initialSlots: Record<number, AssistantBlock> = {};
    blocks.forEach((block, index) => {
      initialSlots[index] = block;
    });
    return {
      ...state,
      items: [...state.items, created],
      toolCalls: nextToolCalls,
      keyToItemId: nextKeyMap,
      nextLocalId: options.entryId ? state.nextLocalId : state.nextLocalId + 1,
      streamingMessageId: options.isStreaming ? id : null,
      replayingPersistedId: null,
      streamingSlotBlocks: options.isStreaming ? initialSlots : {},
    };
  }

  if (role === "custom") {
    if (message.display !== true) return state;
    const { text } = extractUserContent(message.content);
    const title = typeof message.customType === "string" ? message.customType : "扩展消息";
    if (matchedId) {
      const items = state.items.map((item) =>
        item.id === matchedId && item.kind === "notice"
          ? { ...item, entryId: options.entryId ?? item.entryId, text: text || item.text }
          : item,
      );
      for (const key of keys) nextKeyMap[key] = matchedId;
      return { ...state, items, keyToItemId: nextKeyMap };
    }
    const id = options.entryId ? `entry-${options.entryId}` : `msg-${state.nextLocalId}`;
    for (const key of keys) nextKeyMap[key] = id;
    return {
      ...state,
      items: [
        ...state.items,
        { id, kind: "notice", entryId: options.entryId, timestamp, title, text, tone: "info" },
      ],
      keyToItemId: nextKeyMap,
      nextLocalId: options.entryId ? state.nextLocalId : state.nextLocalId + 1,
    };
  }

  if (role === "bashExecution") {
    const command = typeof message.command === "string" ? message.command : "";
    const output = typeof message.output === "string" ? message.output : "";
    const exitCode = typeof message.exitCode === "number" ? message.exitCode : undefined;
    if (matchedId) {
      const items = state.items.map((item) =>
        item.id === matchedId && item.kind === "notice"
          ? { ...item, entryId: options.entryId ?? item.entryId }
          : item,
      );
      for (const key of keys) nextKeyMap[key] = matchedId;
      return { ...state, items, keyToItemId: nextKeyMap };
    }
    const id = options.entryId ? `entry-${options.entryId}` : `msg-${state.nextLocalId}`;
    for (const key of keys) nextKeyMap[key] = id;
    return {
      ...state,
      items: [
        ...state.items,
        {
          id,
          kind: "notice",
          entryId: options.entryId,
          timestamp,
          title: `$ ${command}`,
          text: output || (exitCode !== undefined ? `退出码 ${exitCode}` : ""),
          tone: exitCode && exitCode !== 0 ? "warning" : "info",
        },
      ],
      keyToItemId: nextKeyMap,
      nextLocalId: options.entryId ? state.nextLocalId : state.nextLocalId + 1,
    };
  }

  return state;
}

function ingestSessionEntries(
  base: InternalChatState,
  entries: readonly SessionEntry[],
): InternalChatState {
  let state = base;
  for (const entry of entries) {
    if (state.knownEntryIds[entry.id]) continue;
    const knownEntryIds = { ...state.knownEntryIds, [entry.id]: true as const };
    state = { ...state, knownEntryIds };

    if (entry.type === "message" && isRecord(entry.message)) {
      state = upsertAgentMessage(state, entry.message, {
        entryId: entry.id,
        isStreaming: false,
        phase: "history",
      });
    } else if (entry.type === "compaction") {
      state = {
        ...state,
        items: [
          ...state.items,
          {
            id: `entry-${entry.id}`,
            kind: "notice",
            entryId: entry.id,
            timestamp: parseTimestamp(entry.timestamp),
            title: "上下文已压缩",
            text: entry.summary,
            tone: "info",
          },
        ],
      };
    } else if (entry.type === "branch_summary") {
      state = {
        ...state,
        items: [
          ...state.items,
          {
            id: `entry-${entry.id}`,
            kind: "notice",
            entryId: entry.id,
            timestamp: parseTimestamp(entry.timestamp),
            title: "分支摘要",
            text: entry.summary,
            tone: "info",
          },
        ],
      };
    } else if (entry.type === "custom_message" && entry.display) {
      const { text } = extractUserContent(entry.content);
      state = {
        ...state,
        items: [
          ...state.items,
          {
            id: `entry-${entry.id}`,
            kind: "notice",
            entryId: entry.id,
            timestamp: parseTimestamp(entry.timestamp),
            title: entry.customType,
            text,
            tone: "info",
          },
        ],
      };
    }
  }
  return state;
}

function applyMessageUpdate(
  state: InternalChatState,
  assistantEvent: RawRecord,
): InternalChatState {
  const eventType = assistantEvent.type;
  if (typeof eventType !== "string") return state;

  // 若正在回放已落盘的持久化消息，跳过中间增量以避免闪烁，等待 message_end 权威校正
  if (state.replayingPersistedId && state.streamingMessageId === state.replayingPersistedId) {
    return state;
  }

  let working = state;
  let targetId = working.streamingMessageId;

  if (!targetId) {
    const id = `msg-${working.nextLocalId}`;
    const created: AssistantChatItem = {
      id,
      kind: "assistant",
      timestamp: Date.now(),
      blocks: [],
      isStreaming: true,
    };
    working = {
      ...working,
      items: [...working.items, created],
      streamingMessageId: id,
      streamingSlotBlocks: {},
      nextLocalId: working.nextLocalId + 1,
    };
    targetId = id;
  }

  const contentIndex =
    typeof assistantEvent.contentIndex === "number" ? assistantEvent.contentIndex : 0;
  const slots = { ...working.streamingSlotBlocks };
  let toolCalls = working.toolCalls;
  let keyToItemId = working.keyToItemId;

  if (eventType === "text_start") {
    if (!slots[contentIndex]) slots[contentIndex] = { type: "text", text: "" };
  } else if (eventType === "text_delta" && typeof assistantEvent.delta === "string") {
    const current = slots[contentIndex];
    const prevText = current?.type === "text" ? current.text : "";
    slots[contentIndex] = { type: "text", text: prevText + assistantEvent.delta };
  } else if (eventType === "text_end" && typeof assistantEvent.content === "string") {
    slots[contentIndex] = { type: "text", text: assistantEvent.content };
  } else if (eventType === "thinking_start") {
    if (!slots[contentIndex]) slots[contentIndex] = { type: "thinking", thinking: "" };
  } else if (eventType === "thinking_delta" && typeof assistantEvent.delta === "string") {
    const current = slots[contentIndex];
    const prev = current?.type === "thinking" ? current.thinking : "";
    slots[contentIndex] = { type: "thinking", thinking: prev + assistantEvent.delta };
  } else if (eventType === "thinking_end" && typeof assistantEvent.content === "string") {
    slots[contentIndex] = { type: "thinking", thinking: assistantEvent.content };
  } else if (eventType === "toolcall_start") {
    const id = typeof assistantEvent.id === "string" ? assistantEvent.id : `tc-${contentIndex}`;
    const name = typeof assistantEvent.toolName === "string" ? assistantEvent.toolName : "tool";
    const existing = toolCalls[id];
    toolCalls = {
      ...toolCalls,
      [id]: {
        id,
        name,
        args: existing?.args ?? {},
        argsText: existing?.argsText ?? "",
        status: existing?.status ?? "streaming_args",
        partialResult: existing?.partialResult,
        result: existing?.result,
        isError: existing?.isError,
        durationMs: existing?.durationMs,
        parentToolCallId: existing?.parentToolCallId,
      },
    };
    slots[contentIndex] = { type: "toolCall", toolCallId: id };
    keyToItemId = { ...keyToItemId, [`assistant:tc:${id}`]: targetId };
  } else if (eventType === "toolcall_delta" && typeof assistantEvent.delta === "string") {
    const slot = slots[contentIndex];
    if (slot?.type === "toolCall") {
      const current = toolCalls[slot.toolCallId];
      if (current) {
        const argsText = current.argsText + assistantEvent.delta;
        const parsed = tryParseJsonObject(argsText);
        toolCalls = {
          ...toolCalls,
          [slot.toolCallId]: {
            ...current,
            argsText,
            args: parsed ?? current.args,
          },
        };
      }
    }
  } else if (eventType === "toolcall_end" && isRecord(assistantEvent.toolCall)) {
    const tc = assistantEvent.toolCall;
    const id = typeof tc.id === "string" ? tc.id : undefined;
    if (id) {
      const existing = toolCalls[id];
      const args = isRecord(tc.arguments) ? tc.arguments : existing?.args ?? {};
      toolCalls = {
        ...toolCalls,
        [id]: {
          id,
          name: typeof tc.name === "string" ? tc.name : existing?.name ?? "tool",
          args,
          argsText: existing?.argsText || JSON.stringify(args),
          status: existing && existing.status !== "streaming_args" ? existing.status : "streaming_args",
          partialResult: existing?.partialResult,
          result: existing?.result,
          isError: existing?.isError,
          durationMs: existing?.durationMs,
          parentToolCallId: existing?.parentToolCallId,
        },
      };
      slots[contentIndex] = { type: "toolCall", toolCallId: id };
      keyToItemId = { ...keyToItemId, [`assistant:tc:${id}`]: targetId };
    }
  } else {
    return working;
  }

  const nextBlocks = orderedSlotBlocks(slots);
  const items = working.items.map((item) =>
    item.id === targetId && item.kind === "assistant"
      ? { ...item, blocks: nextBlocks, isStreaming: true }
      : item,
  );
  return {
    ...working,
    items,
    toolCalls,
    keyToItemId,
    streamingSlotBlocks: slots,
  };
}

function reduceEvent(
  state: InternalChatState,
  event: JsonAgentSessionEvent,
): InternalChatState {
  switch (event.type) {
    case "message_start": {
      if (!isRecord(event.message)) return state;
      const message = event.message as RawRecord;
      return upsertAgentMessage(state, message, {
        isStreaming: message.role === "assistant",
        phase: "start",
      });
    }
    case "message_update": {
      if (!isRecord(event.assistantMessageEvent)) return state;
      return applyMessageUpdate(state, event.assistantMessageEvent as RawRecord);
    }
    case "message_end": {
      if (!isRecord(event.message)) return state;
      return upsertAgentMessage(state, event.message as RawRecord, {
        isStreaming: false,
        phase: "end",
      });
    }
    case "tool_execution_start": {
      const existing = state.toolCalls[event.toolCallId];
      const args = isRecord(event.args) ? event.args : existing?.args ?? {};
      return {
        ...state,
        toolCalls: {
          ...state.toolCalls,
          [event.toolCallId]: {
            id: event.toolCallId,
            name: event.toolName,
            args,
            argsText: existing?.argsText || JSON.stringify(args),
            status: "running",
            partialResult: existing?.partialResult,
            result: existing?.result,
            isError: undefined,
            durationMs: existing?.durationMs,
            parentToolCallId: event.parentToolCallId ?? existing?.parentToolCallId,
          },
        },
      };
    }
    case "tool_execution_update": {
      const existing = state.toolCalls[event.toolCallId];
      const args = isRecord(event.args) ? event.args : existing?.args ?? {};
      return {
        ...state,
        toolCalls: {
          ...state.toolCalls,
          [event.toolCallId]: {
            id: event.toolCallId,
            name: event.toolName,
            args,
            argsText: existing?.argsText || JSON.stringify(args),
            status: "running",
            partialResult: event.partialResult,
            result: existing?.result,
            isError: existing?.isError,
            durationMs: existing?.durationMs,
            parentToolCallId: event.parentToolCallId ?? existing?.parentToolCallId,
          },
        },
      };
    }
    case "tool_execution_end": {
      const existing = state.toolCalls[event.toolCallId];
      return {
        ...state,
        toolCalls: {
          ...state.toolCalls,
          [event.toolCallId]: {
            id: event.toolCallId,
            name: event.toolName,
            args: existing?.args ?? {},
            argsText: existing?.argsText ?? "",
            status: event.isError ? "error" : "done",
            partialResult: existing?.partialResult,
            result: event.result,
            isError: event.isError,
            durationMs: event.durationMs ?? existing?.durationMs,
            parentToolCallId: event.parentToolCallId ?? existing?.parentToolCallId,
          },
        },
      };
    }
    case "queue_update":
      return {
        ...state,
        queue: {
          steering: [...event.steering],
          followUp: [...event.followUp],
        },
      };
    case "compaction_start":
      return { ...state, isCompacting: true };
    case "compaction_end": {
      const next: InternalChatState = { ...state, isCompacting: false };
      if (!event.aborted && event.result?.summary) {
        return {
          ...next,
          items: [
            ...next.items,
            {
              id: `msg-${next.nextLocalId}`,
              kind: "notice",
              timestamp: Date.now(),
              title: "上下文已压缩",
              text: event.result.summary,
              tone: "info",
            },
          ],
          nextLocalId: next.nextLocalId + 1,
        };
      }
      if (event.errorMessage) {
        return {
          ...next,
          items: [
            ...next.items,
            {
              id: `msg-${next.nextLocalId}`,
              kind: "notice",
              timestamp: Date.now(),
              title: "上下文压缩失败",
              text: event.errorMessage,
              tone: "warning",
            },
          ],
          nextLocalId: next.nextLocalId + 1,
        };
      }
      return next;
    }
    case "auto_retry_start":
      return {
        ...state,
        retryNotice: `正在自动重试 (${event.attempt}/${event.maxAttempts})：${event.errorMessage}`,
      };
    case "auto_retry_end":
      return {
        ...state,
        retryNotice: event.success ? null : (event.finalError ? `重试失败：${event.finalError}` : null),
      };
    case "agent_settled":
      return {
        ...state,
        streamingMessageId: null,
        replayingPersistedId: null,
        streamingSlotBlocks: {},
        retryNotice: null,
      };
    case "entry_appended":
      return ingestSessionEntries(state, [event.entry]);
    default:
      return state;
  }
}

export const useChatStore = create<ChatStoreState & InternalChatState>((set) => ({
  ...createEmptyInternalState(),
  reset() {
    set(createEmptyInternalState());
  },
  hydrateEntries(entries) {
    set(() => ingestSessionEntries(createEmptyInternalState(), entries));
  },
  mergeHistory(entries) {
    set((state) => ingestSessionEntries(state, entries));
  },
  applyEvent(event) {
    set((state) => reduceEvent(state, event));
  },
}));

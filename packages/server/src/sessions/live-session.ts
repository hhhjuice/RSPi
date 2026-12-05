import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type {
  PermissionMode,
  SessionState,
  SlashCommandItem,
  ThinkingLevel,
  WorkspaceChange,
  WsClientMessage,
  WsServerMessage,
} from "@rspi/protocol";
import type { SessionEntry, RpcSessionState, JsonAgentSessionEvent, RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";
import { sanitizeSessionTitle } from "./auto-title.js";
import { dialogFinished, dialogOpening } from "./dialog-lifecycle.js";
import type { SessionPoolOptions, SessionTarget } from "./pool.js";
import { rpcError, SessionRpc } from "./rpc.js";

interface InitialSessionMeta {
  permissionMode: PermissionMode;
  hasName: boolean;
  hasUserMessage: boolean;
}

async function readInitialSessionMeta(sessionFile: string): Promise<InitialSessionMeta> {
  let permissionMode: PermissionMode = "default";
  let hasName = false;
  let hasUserMessage = false;
  try {
    const raw = await readFile(sessionFile, "utf8");
    const lines = raw.trim().split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      if (
        !line.includes('"rspi-permission"') &&
        !line.includes('"session_info"') &&
        !line.includes('"role":"user"') &&
        !line.includes('"role": "user"')
      ) {
        continue;
      }
      const entry = JSON.parse(line) as {
        type?: string;
        customType?: string;
        name?: unknown;
        data?: { mode?: unknown };
        message?: { role?: unknown };
      };
      if (entry.type === "custom" && entry.customType === "rspi-permission") {
        if (entry.data?.mode === "yolo") permissionMode = "yolo";
        else if (entry.data?.mode === "default") permissionMode = "default";
      } else if (entry.type === "session_info") {
        hasName = typeof entry.name === "string" && entry.name.trim().length > 0;
      } else if (entry.type === "message" && entry.message?.role === "user") {
        hasUserMessage = true;
      }
    }
  } catch {
    // 尚无会话文件或无法读取时回退默认状态
  }
  return { permissionMode, hasName, hasUserMessage };
}

type EventFrame = Extract<WsServerMessage, { type: "event" }>;
type Dialog = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type Send = (message: WsServerMessage) => void;

const dialogExtension = fileURLToPath(new URL(import.meta.url.endsWith(".ts")
  ? "./dialog-lifecycle.ts" : "./sessions/dialog-lifecycle.js", import.meta.url));

function isDialog(request: { method: string }): request is Dialog {
  return ["confirm", "select", "input", "editor"].includes(request.method);
}

function validResponse(request: Dialog, response: RpcExtensionUIResponse) {
  if ("cancelled" in response) return response.cancelled === true;
  if (request.method === "confirm") return "confirmed" in response && typeof response.confirmed === "boolean";
  return "value" in response && typeof response.value === "string"
    && (request.method !== "select" || request.options.includes(response.value));
}

/** 流式增量按到达顺序覆盖最旧的一项，写入不移动已有元素。 */
class Ring<T> {
  private readonly items: T[] = [];
  private next = 0;
  constructor(private readonly capacity: number) {}

  push(item: T) {
    this.items[this.next] = item;
    this.next = (this.next + 1) % this.capacity;
  }

  snapshot(): T[] {
    return this.items.length < this.capacity ? this.items.slice()
      : this.items.slice(this.next).concat(this.items.slice(0, this.next));
  }
}

export class LiveSession {
  private readonly rpc: SessionRpc;
  private readonly listeners = new Set<Send>();
  private readonly pending = new Map<string, Dialog>();
  private readonly dialogIds = new Map<string, string>();
  private readonly openingDialogs = new Set<string>();
  private readonly deadlines = new Map<string, NodeJS.Timeout>();
  private readonly handshake = new AbortController();
  private readonly answering = new Set<string>();
  private readonly events: Ring<EventFrame>;
  private readonly cursors: Ring<{ seq: number; id: string }>;
  private idleTimer?: NodeJS.Timeout;
  private reclaimOnIdle = false;
  private ready = false;
  private finishStartup?: () => void;
  private commands = 0;
  private compacting = false;
  private settled = 0;
  private metricsVersion = 0;
  private agentRunning = false;
  private readonly activeTasks = new Set<string>();
  private current: SessionState = { status: "idle", pendingUiCount: 0, permissionMode: "default" };
  private seq: number;
  private readonly sessionFile: string;
  private readonly rootPath: string;
  private autoTitleEligible = false;
  private autoTitleController?: AbortController;

  constructor(
    target: SessionTarget,
    private readonly options: Required<SessionPoolOptions>,
    seq: number,
    private readonly reclaim: () => void,
    exited: () => void,
    trustedAtStart?: boolean,
  ) {
    this.seq = seq;
    this.sessionFile = target.sessionFile;
    this.rootPath = target.rootPath;
    this.events = new Ring(options.bufferSize);
    this.cursors = new Ring(options.bufferSize + 1);
    this.rpc = new SessionRpc({
      cliPath: options.cliPath, cwd: target.rootPath,
      args: [
        "--extension", dialogExtension,
        ...(trustedAtStart === undefined ? [] : [trustedAtStart ? "--approve" : "--no-approve"]),
        "--session", target.sessionFile,
      ],
      env: { PI_CODING_AGENT_DIR: options.agentDir, RSPI_WEB_DATA_ROOTS: JSON.stringify(options.dataRoots) },
    }, (event) => this.ingest(event), exited);
  }

  get state(): SessionState { return this.current; }
  get isReady() { return this.ready && this.current.status !== "reclaimed"; }
  get lastSeq() { return this.seq; }

  async start() {
    const initialMeta = readInitialSessionMeta(this.sessionFile);
    await this.rpc.start();
    this.ensureOpen();
    const meta = await initialMeta;
    this.current = { ...this.current, permissionMode: meta.permissionMode };
    this.autoTitleEligible = !meta.hasName && !meta.hasUserMessage;
    // RpcClient.start 只等待 100 毫秒；get_state 成功才说明 Pi 已实际加载会话。
    // 若扩展在启动时就发出对话，先允许页面订阅和回复。
    const state = this.rpc.client.getState().catch(async (error) => {
      // 用户可在任意时间答复。启动对话期间，Pi 固定的查询期限与用户输入无关。
      if (!this.pending.size || this.current.status === "reclaimed") throw error;
      return (await this.rpc.command<"get_state">({ type: "get_state" })).data;
    }).then(result => {
      if (result.model && !this.current.model && this.current.status !== "reclaimed") {
        this.current = {
          ...this.current,
          model: { provider: result.model.provider, modelId: result.model.id },
        };
      }
      this.handshake.abort();
      this.touch();
      return result;
    });
    const dialogOrClose = new Promise<void>(resolve => {
      this.finishStartup = resolve;
      if (this.pending.size) resolve();
    });
    try {
      await Promise.race([state, dialogOrClose]);
    } finally {
      this.finishStartup = undefined;
    }
    if (this.current.status === "reclaimed") throw new Error("RPC 会话在启动期间关闭");
    this.ready = true;
    this.touch();
    void this.refreshMetrics(state);
  }

  notifyProjectChange(change: WorkspaceChange) {
    this.publish({type: "project_change", change});
  }

  private publish(message: WsServerMessage) {
    for (const listener of this.listeners) {
      try { listener(message); } catch { this.listeners.delete(listener); }
    }
  }

  /** 更新用量时不覆盖查询期间收到的运行状态或模型变更。 */
  private async refreshMetrics(initialState?: Promise<RpcSessionState>) {
    const version = ++this.metricsVersion;
    try {
      const [state, stats] = await Promise.all([initialState ?? this.rpc.client.getState(), this.rpc.client.getSessionStats()]);
      let availableThinkingLevels: ThinkingLevel[] | undefined = this.current.availableThinkingLevels;
      if (state.thinkingLevel !== undefined) {
        try {
          const levels = await this.rpc.command<"get_available_thinking_levels">({
            type: "get_available_thinking_levels",
          });
          if (Array.isArray(levels.data?.levels)) availableThinkingLevels = levels.data.levels;
        } catch {
          // 兼容不返回思考级别列表的精简测试夹具
        }
      }
      if (version !== this.metricsVersion || this.current.status === "reclaimed") return;
      this.current = {
        ...this.current,
        model: state.model && { provider: state.model.provider, modelId: state.model.id },
        ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
        ...(availableThinkingLevels ? { availableThinkingLevels } : {}),
        contextUsage: stats.contextUsage,
        usage: { tokens: stats.tokens, cost: stats.cost },
      };
      this.publish({ type: "session_state", state: this.current });
    } catch { /* RPC 退出时由子进程监听器发送 reclaimed。 */ }
  }

  private canReclaim() {
    return this.ready && this.handshake.signal.aborted && this.current.status === "idle" &&
      !this.openingDialogs.size && !this.pending.size && !this.commands;
  }

  reclaimWhenIdle(enabled: boolean) {
    if (this.reclaimOnIdle === enabled) return;
    this.reclaimOnIdle = enabled;
    this.touch();
  }

  private touch() {
    clearTimeout(this.idleTimer);
    if (!this.canReclaim()) return;
    this.idleTimer = setTimeout(() => {
      if (this.canReclaim()) this.reclaim();
    }, this.reclaimOnIdle ? 0 : this.options.idleTtlMs).unref();
  }

  private setRunning(agentRunning: boolean) {
    this.agentRunning = agentRunning;
    const status = agentRunning || this.activeTasks.size ? "running" : "idle";
    if (this.current.status === status || this.current.status === "reclaimed") return;
    this.current = { ...this.current, status };
    this.publish({ type: "session_state", state: this.current });
  }

  private syncPendingCount() {
    if (this.current.status === "reclaimed") return;
    const pendingUiCount = this.pending.size;
    if (this.current.pendingUiCount === pendingUiCount) return;
    this.current = { ...this.current, pendingUiCount };
    this.publish({ type: "session_state", state: this.current });
  }

  private trackTask(entry: SessionEntry) {
    if (entry.type !== "custom") return;
    if (entry.customType === "rspi-permission") {
      const data = entry.data as { mode?: unknown } | undefined;
      if (data?.mode === "yolo" || data?.mode === "default") {
        if (this.current.permissionMode !== data.mode) {
          this.current = { ...this.current, permissionMode: data.mode };
          this.publish({ type: "session_state", state: this.current });
        }
      }
      return;
    }
    if (entry.customType !== "rspi-task") return;
    const data = entry.data;
    if (!data || typeof data !== "object" || !("taskId" in data) || typeof data.taskId !== "string" || !("status" in data)) return;
    if (data.status === "running") this.activeTasks.add(data.taskId);
    else if (["done","failed","cancelled","approved","draft"].includes(String(data.status))) this.activeTasks.delete(data.taskId);
    this.setRunning(this.agentRunning);
  }

  private ingest(event: JsonAgentSessionEvent | RpcExtensionUIRequest) {
    if (this.current.status === "reclaimed") return;
    if (event.type === "extension_ui_request") {
      if (event.method === "setStatus" && this.trackDialogStatus(event.statusKey, event.statusText)) {
        this.touch();
        return;
      }
      if (isDialog(event)) {
        const openingKey = this.openingDialogs.values().next().value;
        if (openingKey !== undefined) {
          this.openingDialogs.delete(openingKey);
          this.dialogIds.set(openingKey, event.id);
        }
        this.pending.set(event.id, event);
        if ("timeout" in event && event.timeout) {
          this.deadlines.set(event.id, setTimeout(() => this.resolveDialog(event.id), event.timeout).unref());
        }
        this.finishStartup?.();
      }
      this.publish({ type: "ui_request", request: event });
      if (isDialog(event)) this.syncPendingCount();
    } else {
      const frame: EventFrame = { type: "event", seq: ++this.seq, payload: event };
      this.events.push(frame);
      if (event.type === "entry_appended") {
        this.cursors.push({ seq: this.seq, id: event.entry.id });
      }
      this.publish(frame);
      if (event.type === "entry_appended") this.trackTask(event.entry);
      if (event.type === "session_info_changed" && typeof event.name === "string" && event.name.trim()) {
        this.autoTitleEligible = false;
        this.autoTitleController?.abort();
      }
      if (event.type === "agent_start" || event.type === "compaction_start" || event.type === "auto_retry_start") {
        this.setRunning(true);
      } else if (event.type === "compaction_end" && event.reason === "manual") {
        this.setRunning(false);
      } else if (event.type === "agent_settled") {
        this.settled++;
        this.setRunning(false);
        void this.refreshMetrics();
      }
    }
    this.touch();
  }

  private trackDialogStatus(key: string, value: string | undefined): boolean {
    if (key === dialogOpening) {
      if (value) this.openingDialogs.add(value);
      return true;
    }
    if (key !== dialogFinished) return false;
    if (value) {
      this.openingDialogs.delete(value);
      const id = this.dialogIds.get(value);
      this.dialogIds.delete(value);
      if (id) this.resolveDialog(id);
    }
    return true;
  }

  private resolveDialog(id: string) {
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
    for (const [key, dialogId] of this.dialogIds) {
      if (dialogId === id) this.dialogIds.delete(key);
    }
    if (!this.pending.delete(id)) return;
    this.publish({ type: "ui_resolved", id });
    this.syncPendingCount();
    this.touch();
  }

  async getEntries(since?: string) {
    this.ensureOpen();
    this.commands++;
    this.touch();
    try {
      return await this.rpc.client.getEntries(since);
    } catch (error) {
      if (since && error instanceof Error && error.message.startsWith("Entry not found:")) {
        throw new HTTPException(404, { message: "会话条目不存在" });
      }
      throw rpcError(error);
    } finally {
      this.commands--;
      this.touch();
    }
  }

  private async applySessionName(name: string): Promise<void> {
    this.ensureOpen();
    this.commands++;
    this.touch();
    try {
      await this.rpc.command<"set_session_name">({ type: "set_session_name", name });
    } catch (error) {
      throw rpcError(error);
    } finally {
      this.commands--;
      this.touch();
    }
  }

  async setSessionName(name: string): Promise<void> {
    this.autoTitleEligible = false;
    this.autoTitleController?.abort();
    await this.applySessionName(name);
  }

  private async runAutoTitle(input: {
    userText: string;
    files?: readonly string[];
    attachments?: readonly string[];
    hasImages?: boolean;
  }): Promise<void> {
    const controller = new AbortController();
    this.autoTitleController?.abort();
    this.autoTitleController = controller;
    try {
      const raw = await this.options.generateTitle({
        agentDir: this.options.agentDir,
        cwd: this.rootPath,
        model: this.current.model,
        userText: input.userText,
        files: input.files,
        attachments: input.attachments,
        hasImages: input.hasImages,
        signal: controller.signal,
      });
      if (controller.signal.aborted || this.current.status === "reclaimed") return;
      const title = raw ? sanitizeSessionTitle(raw) : null;
      if (!title) return;
      await this.applySessionName(title);
    } catch (error) {
      // 自动重命名属于增强能力，失败时记录告警并保留默认名称，不影响正常对话。
      if (!controller.signal.aborted && this.current.status !== "reclaimed") {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`RSPi 应用自动会话名称失败: ${msg}`);
      }
    } finally {
      if (this.autoTitleController === controller) this.autoTitleController = undefined;
    }
  }

  async getCommands(): Promise<SlashCommandItem[]> {
    this.ensureOpen();
    this.commands++;
    this.touch();
    try {
      const response = await this.rpc.command<"get_commands">({ type: "get_commands" });
      return (response.data?.commands ?? []).map(cmd => ({
        name: cmd.name,
        description: cmd.description,
        source: cmd.source,
      }));
    } catch (error) {
      throw rpcError(error);
    } finally {
      this.commands--;
      this.touch();
    }
  }

  async subscribe(lastSeq: number | undefined, send: Send, lastEntryId?: string, signal?: AbortSignal): Promise<() => void> {
    this.ensureOpen();
    this.touch();
    const watermark = this.seq;
    const snapshot = this.events.snapshot();
    const oldest = snapshot[0]?.seq ?? watermark + 1;
    const backlog: WsServerMessage[] = [];
    const startupDialogs = new Set<string>();
    const sendStartupDialog = (request: Dialog) => {
      if (startupDialogs.has(request.id)) return;
      startupDialogs.add(request.id);
      send({ type: "ui_request", request });
    };
    let replaying = true;
    let active = true;
    const deliver: Send = message => {
      if (!active) return;
      if (!replaying || message.type === "command_error"
        || (message.type === "project_change" && message.change.customType === "rspi-settings"
          && message.change.data.section === "project-trust")
        || (message.type === "session_state" && message.state.status === "reclaimed")) return send(message);
      if (!this.handshake.signal.aborted && message.type === "ui_request" && isDialog(message.request)) {
        return sendStartupDialog(message.request);
      }
      if (message.type === "ui_resolved" && startupDialogs.delete(message.id)) return send(message);
      backlog.push(message);
    };
    const detach = () => {
      active = false;
      backlog.length = 0;
      this.listeners.delete(deliver);
      signal?.removeEventListener("abort", detach);
    };
    if (signal?.aborted) return detach;
    signal?.addEventListener("abort", detach, { once: true });
    this.listeners.add(deliver);
    try {
      let recoveredIds: Set<string> | undefined;
      let lastDelivered = watermark;
      let skippedThrough = watermark;
      let recoveredLeaf: string | null = null;
      const replayEvent = (event: EventFrame) => {
        if (event.payload.type === "entry_appended" && recoveredIds?.has(event.payload.entry.id)) {
          skippedThrough = Math.max(skippedThrough, event.seq);
        } else if (active) {
          send(event);
          lastDelivered = event.seq;
        }
      };
      if (lastSeq !== undefined && (lastSeq < oldest - 1 || lastSeq > watermark)) {
        if (!this.handshake.signal.aborted) {
          for (const request of this.pending.values()) if (active) sendStartupDialog(request);
          const wake = signal ? AbortSignal.any([signal, this.handshake.signal]) : this.handshake.signal;
          if (!wake.aborted) await once(wake, "abort");
          if (!active) return detach;
        }
        const since = lastEntryId ?? (lastSeq <= watermark
          ? this.cursors.snapshot().findLast(cursor => cursor.seq <= lastSeq)?.id : undefined);
        let history;
        try { history = await this.getEntries(since); }
        catch (error) {
          if (!(error instanceof HTTPException && error.status === 404 && since)) throw error;
          history = await this.getEntries();
        }
        recoveredIds = new Set(history.entries.map(entry => entry.id));
        recoveredLeaf = history.leafId;
        // 历史含已持久化消息；当前运行中尚未落盘的消息/工具增量只存在于环上。
        const tail = snapshot.slice(snapshot.findLastIndex(frame => frame.payload.type === "agent_settled") + 1);
        lastDelivered = tail.length ? tail[0].seq - 1 : watermark;
        skippedThrough = lastDelivered;
        if (active) send({ type: "history", seq: lastDelivered, ...history });
        for (const event of tail) replayEvent({ ...event, replayed: true });
      } else {
        for (const event of snapshot) if (active && (lastSeq === undefined || event.seq > lastSeq)) {
          send({ ...event, replayed: true });
        }
      }
      // 挂起集合和状态在回放完成时取快照，避免重发补历史期间已经答复的对话。
      for (const message of backlog) {
        if (message.type === "session_state" || message.type === "ui_resolved"
          || (message.type === "ui_request" && isDialog(message.request))) continue;
        if (message.type === "event") replayEvent(message);
        else if (active) send(message);
      }
      // 尾部仅有已合并条目时也推进游标，下次重连无需重复补发这些条目。
      if (active && recoveredIds && skippedThrough > lastDelivered) {
        send({ type: "history", seq: skippedThrough, entries: [], leafId: recoveredLeaf });
      }
      replaying = false;
      if (active) send({ type: "session_state", state: this.current });
      for (const request of this.pending.values()) {
        if (active && !startupDialogs.has(request.id)) send({ type: "ui_request", request });
      }
      backlog.length = 0;
      return detach;
    } catch (error) {
      detach();
      throw error;
    }
  }

  private ensureOpen() {
    if (this.current.status === "reclaimed") throw new HTTPException(410, { message: "会话已关闭" });
  }

  async dispatch(message: WsClientMessage): Promise<void> {
    this.ensureOpen();
    const compact = message.type === "compact";
    if (compact && this.compacting) throw new HTTPException(409, { message: "会话正在压缩" });
    if (compact) this.compacting = true;
    this.commands++;
    this.touch();
    try {
      if (message.type === "ui_response") {
        const { response } = message;
        const request = this.pending.get(response.id);
        if (!request || this.answering.has(response.id)) throw new HTTPException(409, { message: "该请求已被答复" });
        if (!validResponse(request, response)) throw new HTTPException(400, { message: "答复与请求不匹配" });
        this.answering.add(response.id);
        try {
          const verifyStartup = !this.handshake.signal.aborted;
          await this.rpc.respond(response);
          if (verifyStartup) {
            try {
              // Pi 1.6.1 仅在 session_start 返回后绑定 stdin。写入管道不能证明 Pi 已读取回复。
              await this.rpc.client.getState();
              this.handshake.abort();
            } catch (cause) {
              const message = "Pi 未读取启动答复。session_start 钩子必须返回后才能从 RPC stdin 接收对话回复。";
              this.publish({ type: "command_error", command: "ui_response", message });
              this.reclaim();
              throw new HTTPException(502, { message, cause });
            }
          }
          this.resolveDialog(response.id);
        } finally { this.answering.delete(response.id); }
      } else if (message.type === "set_permission_mode") {
        await this.rpc.command<"prompt">({
          type: "prompt",
          message: message.mode === "yolo" ? "/yolo yolo" : "/yolo default",
        });
        if (this.current.status !== "reclaimed" && this.current.permissionMode !== message.mode) {
          this.current = { ...this.current, permissionMode: message.mode };
          this.publish({ type: "session_state", state: this.current });
        }
      } else if (message.type === "prompt") {
        const before = this.settled;
        const refs = message.attachments?.map(id => `@${id}`).join(" ");
        const fileRefs = message.files?.length
          ? message.files.map((file) => JSON.stringify(file)).join(" ")
          : "";
        const rawText = message.text.trim();
        const planMatch = /^\/plan\s+([\s\S]+)$/i.exec(rawText);
        const planPrompt = planMatch?.[1]?.trim();
        const isPlanWithPrompt = Boolean(planPrompt && !/^(?:on|off)$/i.test(planPrompt));
        if (isPlanWithPrompt) {
          await this.rpc.command<"prompt">({ type: "prompt", message: "/plan on" });
        }
        const effectiveText = isPlanWithPrompt ? planPrompt! : message.text;
        const baseText = effectiveText.trim()
          ? effectiveText
          : (fileRefs || refs || message.images?.length)
            ? "请查看并分析附带的文件。"
            : "";
        const fullMessage = [baseText, fileRefs, refs].filter(Boolean).join("\n");
        const result = await this.rpc.command<"prompt">({
          type: "prompt", message: fullMessage,
          images: message.images, streamingBehavior: message.mode,
        });
        if (result.data.disposition !== "handled") {
          if (before === this.settled) this.setRunning(true);
          if (this.autoTitleEligible && (isPlanWithPrompt || !rawText.startsWith("/"))) {
            this.autoTitleEligible = false;
            void this.runAutoTitle({
              userText: effectiveText,
              files: message.files,
              attachments: message.attachments,
              hasImages: Boolean(message.images?.length),
            });
          }
        }
      } else if (message.type === "set_model") {
        const { thinkingLevel, ...command } = message;
        await this.rpc.command(command);
        this.current = { ...this.current, model: { provider: command.provider, modelId: command.modelId } };
        if (thinkingLevel !== undefined) {
          await this.rpc.command({ type: "set_thinking_level", level: thinkingLevel });
        }
        void this.refreshMetrics();
      } else {
        await this.rpc.command(message);
        if (message.type !== "abort") void this.refreshMetrics();
      }
    } catch (error) {
      throw rpcError(error);
    } finally {
      if (compact) this.compacting = false;
      this.commands--;
      this.touch();
    }
  }

  markClosed() {
    if (this.current.status === "reclaimed") return;
    this.autoTitleEligible = false;
    this.autoTitleController?.abort();
    this.autoTitleController = undefined;
    clearTimeout(this.idleTimer);
    this.current = { ...this.current, status: "reclaimed", pendingUiCount: 0 };
    this.finishStartup?.();
    this.handshake.abort();
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    this.publish({ type: "session_state", state: this.current });
    this.pending.clear();
    this.dialogIds.clear();
    this.openingDialogs.clear();
    this.listeners.clear();
  }

  stop() { return this.rpc.stop(); }
  terminate() { this.rpc.terminate(); }
}

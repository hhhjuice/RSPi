import { once } from "node:events";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { JsonAgentSessionEvent, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcSessionState, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { PermissionMode, SessionState, SlashCommandItem, WorkspaceChange, WsClientMessage, WsServerMessage } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { sanitizeSessionTitle } from "./auto-title.js";
import { dialogFinished, dialogOpening } from "./dialog-lifecycle.js";
import type { SessionPoolOptions, SessionTarget } from "./pool.js";
import { rpcError, SessionRpc, type WireEvent } from "./rpc.js";

type EventFrame = Extract<WsServerMessage, { type: "event" }>;
type Dialog = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;
export type Send = (message: WsServerMessage, rawJson?: string) => void;
export const DIALOG_EXTENSION = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./dialog-lifecycle.ts" : "./sessions/dialog-lifecycle.js", import.meta.url));
const isDialog = (req: { method: string }): req is Dialog => ["confirm", "select", "input", "editor"].includes(req.method);
const validReply = (req: Dialog, res: RpcExtensionUIResponse) =>
  "cancelled" in res ? res.cancelled === true : req.method === "confirm" ? "confirmed" in res && typeof res.confirmed === "boolean"
    : "value" in res && typeof res.value === "string" && (req.method !== "select" || req.options.includes(res.value));

async function readInitialMeta(sessionFile: string) {
  let permissionMode: PermissionMode = "default", hasName = false, hasUserMessage = false;
  const fh = await open(sessionFile, "r").catch(() => undefined);
  if (!fh) return { permissionMode, hasName, hasUserMessage };
  const s = fh.createReadStream({ autoClose: false }), rl = createInterface({ input: s, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim() || (!line.includes('"rspi-permission"') && !line.includes('"session_info"') && !line.includes('"role":"user"') && !line.includes('"role": "user"'))) continue;
      const e = JSON.parse(line) as { type?: string; customType?: string; name?: unknown; data?: { mode?: unknown }; message?: { role?: unknown } };
      if (e.type === "custom" && e.customType === "rspi-permission" && (e.data?.mode === "yolo" || e.data?.mode === "default")) permissionMode = e.data.mode;
      else if (e.type === "session_info") hasName = typeof e.name === "string" && e.name.trim().length > 0;
      else if (e.type === "message" && e.message?.role === "user") hasUserMessage = true;
    }
  } catch {} finally { rl.close(); s.destroy(); await fh.close(); }
  return { permissionMode, hasName, hasUserMessage };
}

interface Slot { seq: number; frame: EventFrame; jsonStr: string; replayStr?: string }
const replayJson = (s: Slot) => (s.replayStr ??= s.jsonStr.slice(0, -1) + ',"replayed":true}');

export class LiveSession {
  private readonly rpc: SessionRpc; private readonly listeners = new Set<Send>();
  private readonly pending = new Map<string, Dialog>(); private readonly dialogIds = new Map<string, string>();
  private readonly openingDialogs: string[] = []; private readonly deadlines = new Map<string, NodeJS.Timeout>();
  private readonly handshake = new AbortController(); private readonly answering = new Set<string>();
  private readonly ring: Array<Slot | undefined>; private readonly cursors: Array<{ seq: number; id: string }> = [];
  private readonly activeTasks = new Set<string>(); private readonly usingStandby: boolean;
  private ringHead = 0; private ringCount = 0; private ringFirstSeq = 0;
  private idleTimer?: NodeJS.Timeout; private reclaimOnIdle = false; private ready = false;
  private finishStartup?: () => void; private commands = 0; private compacting = false;
  private settled = 0; private metricsVer = 0; private agentRunning = false;
  private current: SessionState = { status: "idle", pendingUiCount: 0, permissionMode: "default" };
  private autoTitleEligible = false; private autoTitleCtrl?: AbortController;
  private cmdChain: Promise<unknown> = Promise.resolve();
  private pendingDelta?: { contentIndex: number; delta: string; template: JsonAgentSessionEvent };
  private deltaScheduled = false;

  constructor(private readonly target: SessionTarget, private readonly options: Required<SessionPoolOptions>, private seq: number, private readonly reclaim: () => void, exited: () => void, trustedAtStart?: boolean, standbyRpc?: SessionRpc) {
    this.ring = new Array(options.bufferSize); this.usingStandby = Boolean(standbyRpc);
    this.rpc = standbyRpc ?? new SessionRpc({
      cliPath: options.cliPath, cwd: target.rootPath,
      args: ["--extension", DIALOG_EXTENSION, ...(trustedAtStart === undefined ? [] : [trustedAtStart ? "--approve" : "--no-approve"]), "--session", target.sessionFile],
      env: { PI_CODING_AGENT_DIR: options.agentDir, RSPI_WEB_DATA_ROOTS: JSON.stringify(options.dataRoots) },
    }, (e) => this.ingest(e), exited);
    if (standbyRpc) this.rpc.setHandlers((e) => this.ingest(e), exited);
  }

  get state(): SessionState { return this.current; }
  get isReady() { return this.ready && this.current.status !== "reclaimed"; }
  get lastSeq() { return this.seq; }
  canReclaim() { return this.ready && this.handshake.signal.aborted && this.current.status === "idle" && !this.openingDialogs.length && !this.pending.size && !this.commands; }
  reclaimWhenIdle(enabled: boolean) { if (this.reclaimOnIdle !== enabled) { this.reclaimOnIdle = enabled; this.touch(); } }
  notifyProjectChange(change: WorkspaceChange) { this.publish({ type: "project_change", change }); }
  private ensureOpen() { if (this.current.status === "reclaimed") throw new HTTPException(410, { message: "会话已关闭" }); }
  private publish(msg: WsServerMessage, rawJson?: string) { const raw = rawJson ?? (this.listeners.size > 1 ? JSON.stringify(msg) : undefined); for (const l of this.listeners) { try { l(msg, raw); } catch { this.listeners.delete(l); } } }
  private patchState(patch: Partial<SessionState>) { if (this.current.status === "reclaimed") return; this.current = { ...this.current, ...patch }; this.publish({ type: "session_state", state: this.current }); }
  private touch() { clearTimeout(this.idleTimer); if (this.canReclaim()) this.idleTimer = setTimeout(() => { if (this.canReclaim()) this.reclaim(); }, this.reclaimOnIdle ? 0 : this.options.idleTtlMs).unref(); }
  private setRunning(running: boolean) { this.agentRunning = running; const status = running || this.activeTasks.size ? "running" : "idle"; if (this.current.status !== status) this.patchState({ status }); }

  async start() {
    const metaP = this.target.permissionMode !== undefined ? Promise.resolve({ permissionMode: this.target.permissionMode, hasName: Boolean(this.target.name), hasUserMessage: Boolean(this.target.hasUserMessage) }) : readInitialMeta(this.target.sessionFile);
    if (this.usingStandby) {
      let wake!: () => void;
      const aborted = new Promise<undefined>((r) => { wake = () => r(undefined); if (this.handshake.signal.aborted) wake(); else this.handshake.signal.addEventListener("abort", wake, { once: true }); });
      let switched;
      try { switched = await Promise.race([this.rpc.command<"switch_session">({ type: "switch_session", sessionPath: this.target.sessionFile }, 10_000), aborted]); }
      finally { this.handshake.signal.removeEventListener("abort", wake); }
      this.ensureOpen();
      if (switched?.data?.cancelled) throw new Error("会话切换被取消");
    }
    else await this.rpc.start();
    this.ensureOpen();
    const meta = await metaP;
    this.current = { ...this.current, permissionMode: meta.permissionMode }; this.autoTitleEligible = !meta.hasName && !meta.hasUserMessage;
    const state = this.rpc.command<"get_state">({ type: "get_state" }, 30_000).then((r) => r.data).catch(async (err) => {
      if (!this.pending.size || this.current.status === "reclaimed") throw err;
      return (await this.rpc.command<"get_state">({ type: "get_state" })).data;
    }).then((res) => {
      if (res.model && !this.current.model && this.current.status !== "reclaimed") this.current = { ...this.current, model: { provider: res.model.provider, modelId: res.model.id } };
      this.handshake.abort(); this.touch(); return res;
    });
    try { await Promise.race([state, new Promise<void>((r) => { this.finishStartup = r; if (this.pending.size) r(); })]); } finally { this.finishStartup = undefined; }
    if (this.current.status === "reclaimed") throw new Error("RPC 会话在启动期间关闭");
    this.ready = true; this.touch(); void this.refreshMetrics(state);
  }

  private async refreshMetrics(initialState?: Promise<RpcSessionState>) {
    const ver = ++this.metricsVer;
    try {
      const [state, stats] = await Promise.all([initialState ?? this.rpc.command<"get_state">({ type: "get_state" }, 30_000).then((r) => r.data), this.rpc.command<"get_session_stats">({ type: "get_session_stats" }, 30_000).then((r) => r.data)]);
      const lv = state.thinkingLevel !== undefined ? await this.rpc.command<"get_available_thinking_levels">({ type: "get_available_thinking_levels" }, 10_000).catch(() => undefined) : undefined;
      const levels = Array.isArray(lv?.data?.levels) ? lv.data.levels : this.current.availableThinkingLevels;
      if (ver !== this.metricsVer || this.current.status === "reclaimed") return;
      this.patchState({ model: state.model && { provider: state.model.provider, modelId: state.model.id }, ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}), ...(levels ? { availableThinkingLevels: levels } : {}), contextUsage: stats.contextUsage, usage: { tokens: stats.tokens, cost: stats.cost } });
    } catch {}
  }

  private emitEvent(payload: JsonAgentSessionEvent) {
    const frame: EventFrame = { type: "event", seq: ++this.seq, payload }, raw = JSON.stringify(frame), cap = this.options.bufferSize, slot: Slot = { seq: frame.seq, frame, jsonStr: raw };
    if (this.ringCount < cap) { if (!this.ringCount) this.ringFirstSeq = frame.seq; this.ring[(this.ringHead + this.ringCount++) % cap] = slot; }
    else { this.ring[this.ringHead] = slot; this.ringHead = (this.ringHead + 1) % cap; this.ringFirstSeq = this.ring[this.ringHead]!.seq; }
    if (payload.type === "entry_appended") { this.cursors.push({ seq: this.seq, id: payload.entry.id }); if (this.cursors.length > cap + 1) this.cursors.shift(); }
    this.publish(frame, raw);
  }

  private flushDelta() {
    if (!this.pendingDelta) return;
    const { delta, template } = this.pendingDelta; this.pendingDelta = undefined;
    const ev = template as Extract<JsonAgentSessionEvent, { type: "message_update" }>;
    this.emitEvent({ ...ev, assistantMessageEvent: { ...(ev.assistantMessageEvent as { type: "text_delta"; contentIndex: number; delta: string }), delta } } as JsonAgentSessionEvent);
  }

  private ingest(event: WireEvent) {
    if (this.current.status === "reclaimed") return;
    if (event.type === "extension_ui_request") {
      this.flushDelta();
      if (event.method === "setStatus" && (event.statusKey === dialogOpening || event.statusKey === dialogFinished)) {
        if (event.statusKey === dialogOpening && event.statusText) this.openingDialogs.push(event.statusText);
        else if (event.statusKey === dialogFinished && event.statusText) {
          const i = this.openingDialogs.indexOf(event.statusText); if (i >= 0) this.openingDialogs.splice(i, 1);
          const id = this.dialogIds.get(event.statusText); this.dialogIds.delete(event.statusText); if (id) this.resolveDialog(id);
        }
        return this.touch();
      }
      if (isDialog(event)) {
        let idx = this.openingDialogs.findIndex((k) => k.startsWith(`${event.method}:`)); if (idx < 0 && this.openingDialogs.length) idx = 0;
        if (idx >= 0) this.dialogIds.set(this.openingDialogs.splice(idx, 1)[0], event.id);
        this.pending.set(event.id, event);
        if ("timeout" in event && event.timeout) this.deadlines.set(event.id, setTimeout(() => this.resolveDialog(event.id), event.timeout).unref());
        this.finishStartup?.();
      }
      this.publish({ type: "ui_request", request: event });
      if (isDialog(event) && this.current.pendingUiCount !== this.pending.size) this.patchState({ pendingUiCount: this.pending.size });
    } else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" && typeof event.assistantMessageEvent.delta === "string") {
      const ci = event.assistantMessageEvent.contentIndex;
      if (this.pendingDelta?.contentIndex === ci) { this.pendingDelta.delta += event.assistantMessageEvent.delta; this.pendingDelta.template = event; }
      else { this.flushDelta(); this.pendingDelta = { contentIndex: ci, delta: event.assistantMessageEvent.delta, template: event }; }
      if (!this.deltaScheduled) { this.deltaScheduled = true; queueMicrotask(() => { this.deltaScheduled = false; this.flushDelta(); }); }
    } else {
      this.flushDelta(); this.emitEvent(event);
      if (event.type === "entry_appended") this.trackEntry(event.entry);
      if (event.type === "session_info_changed" && typeof event.name === "string" && event.name.trim()) { this.autoTitleEligible = false; this.autoTitleCtrl?.abort(); }
      if (event.type === "agent_start" || event.type === "compaction_start" || event.type === "auto_retry_start") this.setRunning(true);
      else if (event.type === "compaction_end" && event.reason === "manual") this.setRunning(false);
      else if (event.type === "agent_settled") {
        this.settled++; this.setRunning(false);
        for (let i = 0; i < this.ringCount - 1; i++) { const s = this.ring[(this.ringHead + i) % this.options.bufferSize]; if (s && s.jsonStr.length > 65_536 && s.frame.payload.type !== "entry_appended") s.replayStr = undefined; }
        void this.refreshMetrics();
      }
    }
    this.touch();
  }

  private trackEntry(entry: SessionEntry) {
    if (entry.type !== "custom") return;
    if (entry.customType === "rspi-permission") {
      const m = (entry.data as { mode?: unknown } | undefined)?.mode;
      if ((m === "yolo" || m === "default") && this.current.permissionMode !== m) this.patchState({ permissionMode: m });
    } else if (entry.customType === "rspi-task" && entry.data && typeof entry.data === "object" && "taskId" in entry.data && typeof entry.data.taskId === "string" && "status" in entry.data) {
      if (entry.data.status === "running") this.activeTasks.add(entry.data.taskId);
      else if (["done", "failed", "cancelled", "approved", "draft"].includes(String(entry.data.status))) this.activeTasks.delete(entry.data.taskId);
      this.setRunning(this.agentRunning);
    }
  }

  private resolveDialog(id: string) {
    clearTimeout(this.deadlines.get(id)); this.deadlines.delete(id);
    for (const [k, v] of this.dialogIds) if (v === id) this.dialogIds.delete(k);
    if (!this.pending.delete(id)) return;
    this.publish({ type: "ui_resolved", id });
    if (this.current.pendingUiCount !== this.pending.size) this.patchState({ pendingUiCount: this.pending.size });
    this.touch();
  }

  private async withCmd<T>(fn: () => Promise<T>): Promise<T> {
    this.ensureOpen(); this.commands++; this.touch();
    try { return await fn(); } catch (e) { throw rpcError(e); } finally { this.commands--; this.touch(); }
  }

  getEntries(since?: string) {
    return this.withCmd(async () => {
      try { return (await this.rpc.command<"get_entries">({ type: "get_entries", ...(since ? { since } : {}) })).data; }
      catch (e) { if (since && e instanceof Error && e.message.startsWith("Entry not found:")) throw new HTTPException(404, { message: "会话条目不存在" }); throw e; }
    });
  }
  setSessionName(name: string) { this.autoTitleEligible = false; this.autoTitleCtrl?.abort(); return this.withCmd(async () => { await this.rpc.command<"set_session_name">({ type: "set_session_name", name }); }); }
  getCommands(): Promise<SlashCommandItem[]> { return this.withCmd(async () => ((await this.rpc.command<"get_commands">({ type: "get_commands" })).data?.commands ?? []).map(({ name, description, source }) => ({ name, description, source }))); }

  private async runAutoTitle(input: { userText: string; files?: readonly string[]; hasImages?: boolean }) {
    const ctrl = new AbortController(); this.autoTitleCtrl?.abort(); this.autoTitleCtrl = ctrl;
    try {
      const raw = await this.options.generateTitle({ agentDir: this.options.agentDir, cwd: this.target.rootPath, model: this.current.model, ...input, signal: ctrl.signal });
      const title = !ctrl.signal.aborted && this.current.status !== "reclaimed" && raw ? sanitizeSessionTitle(raw) : null;
      if (title) await this.withCmd(async () => { await this.rpc.command<"set_session_name">({ type: "set_session_name", name: title }); });
    } catch (e) { if (!ctrl.signal.aborted && this.current.status !== "reclaimed") console.warn(`RSPi 应用自动会话名称失败: ${e instanceof Error ? e.message : String(e)}`); }
    finally { if (this.autoTitleCtrl === ctrl) this.autoTitleCtrl = undefined; }
  }

  async subscribe(lastSeq: number | undefined, send: Send, lastEntryId?: string, signal?: AbortSignal): Promise<() => void> {
    this.ensureOpen(); this.flushDelta(); this.touch();
    const watermark = this.seq, cap = this.options.bufferSize, oldest = this.ringCount ? this.ringFirstSeq : watermark + 1;
    const backlog: Array<{ msg: WsServerMessage; raw?: string }> = [], startupDialogs = new Set<string>();
    const sendStartup = (request: Dialog) => { if (!startupDialogs.has(request.id)) { startupDialogs.add(request.id); send({ type: "ui_request", request }); } };
    let replaying = true, active = true;
    const deliver: Send = (msg, raw) => {
      if (!active) return;
      if (!replaying || msg.type === "command_error" || (msg.type === "project_change" && msg.change.customType === "rspi-settings" && msg.change.data.section === "project-trust") || (msg.type === "session_state" && msg.state.status === "reclaimed")) return send(msg, raw);
      if (!this.handshake.signal.aborted && msg.type === "ui_request" && isDialog(msg.request)) return sendStartup(msg.request);
      if (msg.type === "ui_resolved" && startupDialogs.delete(msg.id)) return send(msg, raw);
      backlog.push({ msg, raw });
    };
    const detach = () => { active = false; backlog.length = 0; this.listeners.delete(deliver); signal?.removeEventListener("abort", detach); };
    if (signal?.aborted) return detach;
    signal?.addEventListener("abort", detach, { once: true }); this.listeners.add(deliver);
    try {
      let recIds: Set<string> | undefined, lastDel = watermark, skipped = watermark, recLeaf: string | null = null;
      const emit = (ev: EventFrame, raw?: string) => { if (ev.payload.type === "entry_appended" && recIds?.has(ev.payload.entry.id)) skipped = Math.max(skipped, ev.seq); else if (active) { send(ev, raw); lastDel = ev.seq; } };
      if (lastSeq !== undefined && (lastSeq < oldest - 1 || lastSeq > watermark)) {
        const since = lastEntryId ?? (lastSeq <= watermark ? this.cursors.findLast((c) => c.seq <= lastSeq)?.id : undefined);
        let settledIdx = -1;
        for (let i = this.ringCount - 1; i >= 0; i--) if (this.ring[(this.ringHead + i) % cap]!.frame.payload.type === "agent_settled") { settledIdx = i; break; }
        const tail: Slot[] = [];
        for (let i = settledIdx + 1; i < this.ringCount; i++) tail.push(this.ring[(this.ringHead + i) % cap]!);
        if (!this.handshake.signal.aborted) {
          for (const req of this.pending.values()) if (active) sendStartup(req);
          const wake = signal ? AbortSignal.any([signal, this.handshake.signal]) : this.handshake.signal;
          if (!wake.aborted) await once(wake, "abort");
          if (!active) return detach;
        }
        let history; try { history = await this.getEntries(since); } catch (e) { if (!(e instanceof HTTPException && e.status === 404 && since)) throw e; history = await this.getEntries(); }
        recIds = new Set(history.entries.map((e) => e.id)); recLeaf = history.leafId; lastDel = tail.length ? tail[0].seq - 1 : watermark; skipped = lastDel;
        if (active) send({ type: "history", seq: lastDel, ...history });
        for (const s of tail) emit({ ...s.frame, replayed: true }, replayJson(s));
      } else if (this.ringCount) {
        for (let i = lastSeq === undefined ? 0 : Math.max(0, lastSeq - this.ringFirstSeq + 1); i < this.ringCount && active; i++) { const s = this.ring[(this.ringHead + i) % cap]!; send({ ...s.frame, replayed: true }, replayJson(s)); }
      }
      for (const { msg, raw } of backlog) { if (msg.type === "session_state" || msg.type === "ui_resolved" || (msg.type === "ui_request" && isDialog(msg.request))) continue; if (msg.type === "event") emit(msg, raw); else if (active) send(msg, raw); }
      if (active && recIds && skipped > lastDel) send({ type: "history", seq: skipped, entries: [], leafId: recLeaf });
      replaying = false;
      if (active) send({ type: "session_state", state: this.current });
      for (const req of this.pending.values()) if (active && !startupDialogs.has(req.id)) send({ type: "ui_request", request: req });
      backlog.length = 0; return detach;
    } catch (e) { detach(); throw e; }
  }

  dispatch(message: WsClientMessage): Promise<void> {
    if (message.type === "abort" || message.type === "ui_response" || message.type === "compact") return this.dispatchNow(message);
    const run = this.cmdChain.then(() => this.dispatchNow(message), () => this.dispatchNow(message));
    this.cmdChain = run.catch(() => {}); return run;
  }

  private async dispatchNow(msg: WsClientMessage): Promise<void> {
    this.ensureOpen();
    const compact = msg.type === "compact";
    if (compact && this.compacting) throw new HTTPException(409, { message: "会话正在压缩" });
    if (compact) this.compacting = true;
    try {
      await this.withCmd(async () => {
        if (msg.type === "ui_response") {
          const { response } = msg, req = this.pending.get(response.id);
          if (!req || this.answering.has(response.id)) throw new HTTPException(409, { message: "该请求已被答复" });
          if (!validReply(req, response)) throw new HTTPException(400, { message: "答复与请求不匹配" });
          this.answering.add(response.id);
          try {
            const verify = !this.handshake.signal.aborted; await this.rpc.respond(response);
            if (verify) {
              try { await this.rpc.command<"get_state">({ type: "get_state" }, 30_000); this.handshake.abort(); }
              catch (cause) {
                const message = "Pi 未读取启动答复。session_start 钩子必须返回后才能从 RPC stdin 接收对话回复。";
                this.publish({ type: "command_error", command: "ui_response", message }); this.reclaim();
                throw new HTTPException(502, { message, cause });
              }
            }
            this.resolveDialog(response.id);
          } finally { this.answering.delete(response.id); }
        } else if (msg.type === "set_permission_mode") {
          await this.rpc.command<"prompt">({ type: "prompt", message: msg.mode === "yolo" ? "/yolo yolo" : "/yolo default" });
          if (this.current.permissionMode !== msg.mode) this.patchState({ permissionMode: msg.mode });
        } else if (msg.type === "prompt") {
          const before = this.settled, refs = msg.files?.length ? msg.files.map((f) => JSON.stringify(f)).join(" ") : "", raw = msg.text.trim();
          const planPrompt = /^\/plan\s+([\s\S]+)$/i.exec(raw)?.[1]?.trim(), isPlan = Boolean(planPrompt && !/^(?:on|off)$/i.test(planPrompt));
          if (isPlan) await this.rpc.command<"prompt">({ type: "prompt", message: "/plan on" });
          const eff = isPlan ? planPrompt! : msg.text, base = eff.trim() || (refs || msg.images?.length ? "请查看并分析附带的文件。" : "");
          const res = await this.rpc.command<"prompt">({ type: "prompt", message: [base, refs].filter(Boolean).join("\n"), images: msg.images, streamingBehavior: msg.mode });
          if (res.data.disposition !== "handled") {
            if (before === this.settled) this.setRunning(true);
            if (this.autoTitleEligible && (isPlan || !raw.startsWith("/"))) { this.autoTitleEligible = false; void this.runAutoTitle({ userText: eff, files: msg.files, hasImages: Boolean(msg.images?.length) }); }
          }
        } else if (msg.type === "set_model") {
          const { thinkingLevel, ...cmd } = msg; await this.rpc.command(cmd);
          this.current = { ...this.current, model: { provider: cmd.provider, modelId: cmd.modelId } };
          if (thinkingLevel !== undefined) await this.rpc.command({ type: "set_thinking_level", level: thinkingLevel });
          void this.refreshMetrics();
        } else { await this.rpc.command(msg); if (msg.type !== "abort") void this.refreshMetrics(); }
      });
    } finally { if (compact) this.compacting = false; }
  }

  markClosed() {
    if (this.current.status === "reclaimed") return;
    this.flushDelta(); this.autoTitleEligible = false; this.autoTitleCtrl?.abort(); this.autoTitleCtrl = undefined;
    clearTimeout(this.idleTimer); this.current = { ...this.current, status: "reclaimed", pendingUiCount: 0 };
    this.finishStartup?.(); this.handshake.abort();
    for (const t of this.deadlines.values()) clearTimeout(t);
    this.deadlines.clear(); this.publish({ type: "session_state", state: this.current });
    this.pending.clear(); this.dialogIds.clear(); this.openingDialogs.length = 0; this.listeners.clear();
  }
  stop() { return this.rpc.stop(); }
  terminate() { this.rpc.terminate(); }
}

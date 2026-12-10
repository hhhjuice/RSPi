import { isAbsolute, relative, sep } from "node:path";
import type { PermissionMode, WorkspaceChange } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { defaultGenerateSessionTitle, type SessionTitleGenerator } from "./auto-title.js";
import { DIALOG_EXTENSION, LiveSession } from "./live-session.js";
import { rpcError, SessionRpc } from "./rpc.js";

export { LiveSession };
export interface SessionTarget { id: string; projectId?: string; rootPath: string; sessionFile: string; name?: string; permissionMode?: PermissionMode; hasUserMessage?: boolean }
export interface SessionPoolOptions { cliPath: string; agentDir: string; maxSessions?: number; idleTtlMs?: number; dataRoots?: readonly string[]; bufferSize?: number; generateTitle?: SessionTitleGenerator; standby?: boolean }
interface Slot { target: SessionTarget; live: LiveSession; started: Promise<LiveSession>; trustedAtStart: boolean | undefined; lastUsedAt: number; closing?: Promise<void> }
interface Standby { rootPath: string; trustedAtStart: boolean | undefined; rpc: SessionRpc; ready: Promise<boolean>; claimed: boolean; timer?: NodeJS.Timeout }

const underRoot = (root: string, target: string) => { const r = relative(root, target); return r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r); };

export class SessionPool {
  private readonly options: Required<SessionPoolOptions>;
  private readonly slots = new Map<string, Slot>();
  private standby?: Standby;
  private standbyUnsupported = false;
  private stopped = false;
  private epoch = 0;

  constructor(options: SessionPoolOptions, private readonly resolveTrust?: (rootPath: string) => boolean) {
    this.options = {
      ...options, maxSessions: options.maxSessions ?? 4, idleTtlMs: options.idleTtlMs ?? 30 * 60_000,
      dataRoots: options.dataRoots ?? [], bufferSize: options.bufferSize ?? 1024,
      generateTitle: options.generateTitle ?? defaultGenerateSessionTitle, standby: options.standby ?? true,
    };
    for (const k of ["maxSessions", "idleTtlMs", "bufferSize"] as const) {
      if (!Number.isSafeInteger(this.options[k]) || this.options[k] < 1) throw new RangeError(`无效配置 ${k}`);
    }
  }

  private slot(id: string, target?: SessionTarget) {
    const s = this.slots.get(id);
    if (target && s && (target.id !== id || s.target.projectId !== target.projectId || s.target.rootPath !== target.rootPath || s.target.sessionFile !== target.sessionFile)) {
      throw new HTTPException(409, { message: "会话 ID 已关联其他项目或文件" });
    }
    return s;
  }

  peek(id: string, target?: SessionTarget) {
    const s = this.slot(id, target);
    if (s?.live.isReady) { s.lastUsedAt = Date.now(); return s.live; }
  }

  warmStandby(rootPath: string) {
    if (this.stopped || !this.options.standby || this.standbyUnsupported) return;
    const trusted = this.resolveTrust?.(rootPath);
    if (this.standby?.rootPath === rootPath && this.standby.trustedAtStart === trusted && this.standby.rpc.isAlive) return;
    void this.dropStandby();
    let entry!: Standby;
    const rpc = new SessionRpc({
      cliPath: this.options.cliPath, cwd: rootPath,
      args: ["--extension", DIALOG_EXTENSION, ...(trusted === undefined ? [] : [trusted ? "--approve" : "--no-approve"]), "--no-session"],
      env: { PI_CODING_AGENT_DIR: this.options.agentDir, RSPI_WEB_DATA_ROOTS: JSON.stringify(this.options.dataRoots) },
    }, () => {}, () => { if (this.standby === entry) { clearTimeout(entry.timer); this.standby = undefined; } });
    const ready = rpc.start().then(() => rpc.command<"get_state">({ type: "get_state" }, 10_000)).then(() => {
      if ((!entry.claimed && this.standby !== entry) || this.stopped) { void rpc.stop(); return false; }
      if (!entry.claimed) entry.timer = setTimeout(() => { if (this.standby === entry) void this.dropStandby(); }, this.options.idleTtlMs).unref();
      return true;
    }).catch(() => { if (this.standby === entry) { clearTimeout(entry.timer); this.standby = undefined; } void rpc.stop(); return false; });
    this.standby = entry = { rootPath, trustedAtStart: trusted, rpc, ready, claimed: false };
  }

  private async dropStandby(matchRoot?: string) {
    const cur = this.standby;
    if (!cur || (matchRoot && !underRoot(matchRoot, cur.rootPath))) return;
    clearTimeout(cur.timer); this.standby = undefined;
    await cur.rpc.stop();
  }

  notifyProjectChange(projectId: string | undefined, change: WorkspaceChange) {
    for (const { target, live } of this.slots.values()) if (projectId === undefined || target.projectId === projectId) live.notifyProjectChange(change);
  }
  reclaimIdleSessions(projectId?: string) {
    void this.dropStandby();
    for (const { target, live } of this.slots.values()) if (projectId === undefined || target.projectId === projectId) live.reclaimWhenIdle(true);
  }
  async closeProject(rootPath: string, projectId?: string) {
    await this.dropStandby(rootPath);
    await Promise.all([...this.slots].filter(([, { target }]) => target.rootPath === rootPath && (projectId === undefined || target.projectId === projectId)).map(([id]) => this.close(id)));
  }
  async applyProjectTrust(rootPath: string) {
    if (!this.resolveTrust) return;
    await this.dropStandby(rootPath);
    const closing: Promise<void>[] = [], trustByRoot = new Map<string, boolean>();
    for (const [id, { target, live, trustedAtStart }] of this.slots) {
      if (!underRoot(rootPath, target.rootPath)) continue;
      const trusted = trustByRoot.get(target.rootPath) ?? this.resolveTrust(target.rootPath);
      trustByRoot.set(target.rootPath, trusted);
      if (trustedAtStart && !trusted) closing.push(this.close(id));
      else live.reclaimWhenIdle(trustedAtStart === false && trusted);
    }
    await Promise.all(closing);
  }

  async open(target: SessionTarget, signal?: AbortSignal): Promise<LiveSession> {
    signal?.throwIfAborted();
    if (this.stopped) throw new HTTPException(503, { message: "服务正在关闭" });
    const current = this.slot(target.id, target);
    if (current?.closing) { await current.closing; return this.open(target, signal); }
    if (current) { current.lastUsedAt = Date.now(); return current.started; }
    if (this.slots.size >= this.options.maxSessions) {
      let victim: [string, Slot] | undefined;
      for (const e of this.slots) if (!e[1].closing && e[1].live.canReclaim() && (!victim || e[1].lastUsedAt < victim[1].lastUsedAt)) victim = e;
      if (!victim) throw new HTTPException(503, { message: "活动会话已达上限" });
      await this.close(victim[0]);
      return this.open(target, signal);
    }

    const trustedAtStart = this.resolveTrust?.(target.rootPath);
    let standbyRpc: SessionRpc | undefined;
    if (this.standby && this.standby.rootPath === target.rootPath && this.standby.trustedAtStart === trustedAtStart) {
      const cur = this.standby; cur.claimed = true; clearTimeout(cur.timer); this.standby = undefined;
      if (await cur.ready && cur.rpc.isAlive) standbyRpc = cur.rpc;
    }
    if (signal?.aborted) { await standbyRpc?.stop(); signal.throwIfAborted(); }
    if (this.stopped) { await standbyRpc?.stop(); throw new HTTPException(503, { message: "服务正在关闭" }); }
    if (this.resolveTrust?.(target.rootPath) !== trustedAtStart) { await standbyRpc?.stop(); return this.open(target, signal); }
    let recheck: Slot | undefined;
    try { recheck = this.slot(target.id, target); } catch (e) { await standbyRpc?.stop(); throw e; }
    if (recheck || this.slots.size >= this.options.maxSessions) { await standbyRpc?.stop(); return this.open(target, signal); }

    const epoch = this.epoch = Math.max(Date.now() * 1024, this.epoch + 1);
    const build = (rpc?: SessionRpc) => {
      const release = () => {
        this.epoch = Math.max(this.epoch, live.lastSeq); live.markClosed();
        const s = this.slots.get(target.id); if (s?.live === live && !s.closing) this.slots.delete(target.id);
      };
      const live = new LiveSession(target, this.options, epoch, () => { void this.close(target.id); }, release, trustedAtStart, rpc);
      return { live, release };
    };
    let { live, release } = build(standbyRpc);
    const slotObj: Slot = { target: { ...target }, live, started: undefined!, trustedAtStart, lastUsedAt: Date.now() };
    slotObj.started = live.start().then(() => live).catch(async (err) => {
      await live.stop(); release();
      const closed = err instanceof HTTPException && err.status === 410;
      const canReuseSlot = !this.slots.has(target.id) || this.slots.get(target.id) === slotObj;
      if (standbyRpc && !closed && !slotObj.closing && !this.stopped && !signal?.aborted && canReuseSlot && this.resolveTrust?.(target.rootPath) === trustedAtStart) {
        this.standbyUnsupported = true;
        ({ live, release } = build(undefined)); slotObj.live = live; this.slots.set(target.id, slotObj);
        try { await live.start(); return live; } catch (e2) { await live.stop(); release(); throw rpcError(e2); }
      }
      throw rpcError(err);
    });
    this.slots.set(target.id, slotObj);
    return slotObj.started;
  }

  async close(id: string, target?: SessionTarget) {
    const slot = this.slot(id, target);
    if (!slot) return;
    if (!slot.closing) {
      slot.closing = slot.started.catch(() => undefined).then(() => slot.live.stop()).finally(() => { if (this.slots.get(id) === slot) this.slots.delete(id); });
      slot.live.markClosed();
    }
    await slot.closing;
    if (!this.slots.size) await this.dropStandby(slot.target.rootPath);
  }

  terminateChildren() {
    this.stopped = true;
    if (this.standby) { const s = this.standby; clearTimeout(s.timer); this.standby = undefined; s.rpc.terminate(); }
    for (const s of this.slots.values()) s.live.terminate();
  }
  async shutdown() { this.stopped = true; await Promise.all([this.dropStandby(), ...[...this.slots.keys()].map((id) => this.close(id))]); }
}

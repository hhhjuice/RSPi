import { isAbsolute, relative, sep } from "node:path";
import type { WorkspaceChange } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { defaultGenerateSessionTitle, type SessionTitleGenerator } from "./auto-title.js";
import { LiveSession } from "./live-session.js";
import { rpcError } from "./rpc.js";

export { LiveSession };

export interface SessionTarget {
  id: string;
  projectId?: string;
  rootPath: string;
  sessionFile: string;
}

export interface SessionPoolOptions {
  cliPath: string;
  agentDir: string;
  maxSessions?: number;
  idleTtlMs?: number;
  dataRoots?: readonly string[];
  bufferSize?: number;
  generateTitle?: SessionTitleGenerator;
}

interface Slot {
  target: SessionTarget;
  live: LiveSession;
  started: Promise<LiveSession>;
  trustedAtStart: boolean | undefined;
  closing?: Promise<void>;
}

export class SessionPool {
  private readonly options: Required<SessionPoolOptions>;
  private readonly slots = new Map<string, Slot>();
  private stopped = false;
  // 每次启动使用新序号范围，让上一个子进程的游标触发持久历史恢复。
  private epoch = 0;

  constructor(options: SessionPoolOptions, private readonly resolveTrust?: (rootPath: string) => boolean) {
    this.options = {
      ...options,
      maxSessions: options.maxSessions ?? 4,
      idleTtlMs: options.idleTtlMs ?? 30 * 60_000,
      dataRoots: options.dataRoots ?? [],
      bufferSize: options.bufferSize ?? 1024,
      generateTitle: options.generateTitle ?? defaultGenerateSessionTitle,
    };
    for (const key of ["maxSessions", "idleTtlMs", "bufferSize"] as const) {
      if (!Number.isSafeInteger(this.options[key]) || this.options[key] < 1) throw new RangeError(`无效配置 ${key}`);
    }
  }

  private slot(id: string, target?: SessionTarget) {
    const slot = this.slots.get(id);
    if (target && slot && (target.id !== id || slot.target.projectId !== target.projectId ||
        slot.target.rootPath !== target.rootPath || slot.target.sessionFile !== target.sessionFile)) {
      throw new HTTPException(409, { message: "会话 ID 已关联其他项目或文件" });
    }
    return slot;
  }

  peek(id: string, target?: SessionTarget): LiveSession | undefined {
    const live = this.slot(id, target)?.live;
    return live?.isReady ? live : undefined;
  }

  notifyProjectChange(projectId: string | undefined, change: WorkspaceChange) {
    for (const {target, live} of this.slots.values()) {
      if (projectId === undefined || target.projectId === projectId) live.notifyProjectChange(change);
    }
  }

  reclaimIdleSessions(projectId?: string) {
    for (const { target, live } of this.slots.values()) {
      if (projectId === undefined || target.projectId === projectId) {
        live.reclaimWhenIdle(true);
      }
    }
  }

  async closeProject(rootPath: string, projectId?: string) {
    const sessions = [...this.slots].filter(([, { target }]) =>
      target.rootPath === rootPath && (projectId === undefined || target.projectId === projectId));
    await Promise.all(sessions.map(([id]) => this.close(id)));
  }

  async applyProjectTrust(rootPath: string) {
    if (!this.resolveTrust) return;
    const closing: Promise<void>[] = [];
    const trustByRoot = new Map<string, boolean>();
    for (const [id, { target, live, trustedAtStart }] of this.slots) {
      const path = relative(rootPath, target.rootPath);
      if (path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) continue;
      const trusted = trustByRoot.get(target.rootPath) ?? this.resolveTrust(target.rootPath);
      trustByRoot.set(target.rootPath, trusted);
      if (trustedAtStart && !trusted) {
        closing.push(this.close(id));
      } else {
        live.reclaimWhenIdle(trustedAtStart === false && trusted);
      }
    }
    await Promise.all(closing);
  }

  async open(target: SessionTarget, signal?: AbortSignal): Promise<LiveSession> {
    signal?.throwIfAborted();
    if (this.stopped) throw new HTTPException(503, { message: "服务正在关闭" });
    const current = this.slot(target.id, target);
    if (current?.closing) {
      await current.closing;
      return this.open(target, signal);
    }
    if (current) return current.started;
    if (this.slots.size >= this.options.maxSessions) throw new HTTPException(503, { message: "活动会话已达上限" });
    const epoch = this.epoch = Math.max(Date.now() * 1024, this.epoch + 1);
    const release = () => {
      this.epoch = Math.max(this.epoch, live.lastSeq);
      live.markClosed();
      const slot = this.slots.get(target.id);
      if (slot?.live === live && !slot.closing) this.slots.delete(target.id);
    };
    const trustedAtStart = this.resolveTrust?.(target.rootPath);
    const live = new LiveSession(target, this.options, epoch, () => { void this.close(target.id); }, release, trustedAtStart);
    const started = live.start().then(() => live).catch(async (error) => {
      await live.stop();
      release();
      throw rpcError(error);
    });
    this.slots.set(target.id, { target: { ...target }, live, started, trustedAtStart });
    return started;
  }

  async close(id: string, target?: SessionTarget): Promise<void> {
    const slot = this.slot(id, target);
    if (!slot) return;
    if (!slot.closing) {
      slot.closing = slot.started.catch(() => undefined).then(() => slot.live.stop()).finally(() => {
        if (this.slots.get(id) === slot) this.slots.delete(id);
      });
      slot.live.markClosed();
    }
    await slot.closing;
  }

  terminateChildren(): void {
    this.stopped = true;
    for (const slot of this.slots.values()) slot.live.terminate();
  }

  async shutdown() {
    this.stopped = true;
    await Promise.all([...this.slots.keys()].map(id => this.close(id)));
  }
}

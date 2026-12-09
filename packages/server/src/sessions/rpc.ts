import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface, type Interface } from "node:readline";
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";

export const rpcError = (error: unknown) =>
  error instanceof HTTPException ? error : new HTTPException(502, { message: error instanceof Error ? error.message : "RPC 调用失败", cause: error });
export type WireEvent = JsonAgentSessionEvent | RpcExtensionUIRequest;
type Success<T> = Extract<RpcResponse, { command: T; success: true }>;
export interface SessionRpcOptions { cliPath: string; cwd?: string; args?: string[]; env?: Record<string, string> }

export class SessionRpc {
  private child?: ChildProcessWithoutNullStreams;
  private rl?: Interface;
  private nextId = 0;
  private stderrTail = "";
  private exited = false;
  private readonly pending = new Map<string, { resolve: (r: RpcResponse) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();

  constructor(private readonly options: SessionRpcOptions, private listener: (e: WireEvent) => void, private onExitCb: () => void) {}
  get isAlive() { return Boolean(this.child && !this.exited && this.child.exitCode === null && this.child.signalCode === null); }
  setHandlers(listener: (e: WireEvent) => void, onExit: () => void) { this.listener = listener; this.onExitCb = onExit; }

  private failAll(reason: Error) {
    if (this.exited) return;
    this.exited = true;
    for (const r of this.pending.values()) { if (r.timer) clearTimeout(r.timer); r.reject(reason); }
    this.pending.clear();
    this.rl?.close();
    this.onExitCb();
  }

  async start() {
    const child = spawn(process.execPath, [this.options.cliPath, "--mode", "rpc", ...(this.options.args ?? [])], {
      cwd: this.options.cwd, env: { ...process.env, ...this.options.env }, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.on("data", (c: Buffer) => { this.stderrTail = (this.stderrTail + c.toString("utf8")).slice(-4096); });
    child.stdin.on("error", () => {});
    this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: WireEvent | RpcResponse;
      try { msg = JSON.parse(line) as WireEvent | RpcResponse; } catch { return; }
      if (msg.type !== "response") return this.listener(msg);
      const w = msg.id ? this.pending.get(msg.id) : undefined;
      if (w) { this.pending.delete(msg.id!); if (w.timer) clearTimeout(w.timer); w.resolve(msg); }
    });
    child.once("error", (e) => this.failAll(new Error(`${e.message} Stderr: ${this.stderrTail}`)));
    child.once("exit", (c, s) => this.failAll(new Error(`RPC 进程已退出 (${c ?? s}) Stderr: ${this.stderrTail}`)));
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("RPC 进程启动失败");
  }

  private async write(message: RpcCommand | RpcExtensionUIResponse) {
    const stdin = this.child?.stdin;
    if (!stdin?.writable || stdin.destroyed || this.exited) throw new Error("RPC 输入已关闭");
    let ok = true;
    await new Promise<void>((res, rej) => { ok = stdin.write(JSON.stringify(message) + "\n", (e) => (e ? rej(e) : res())); });
    if (!ok && stdin.writable && !stdin.destroyed && !this.exited) await once(stdin, "drain").catch(() => {});
  }

  respond(response: RpcExtensionUIResponse) { return this.write(response); }

  async command<T extends RpcCommand["type"]>(command: Extract<RpcCommand, { type: T }>, timeoutMs?: number): Promise<Success<T>> {
    const id = `rspi_${++this.nextId}`;
    const response = await new Promise<RpcResponse>((resolve, reject) => {
      const timer = timeoutMs !== undefined
        ? setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC ${command.type} 超时 Stderr: ${this.stderrTail}`)); }, timeoutMs).unref()
        : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...command, id }).catch((e) => { if (timer) clearTimeout(timer); this.pending.delete(id); reject(e); });
    });
    if (!response.success) throw new Error(response.error);
    return response as Success<T>;
  }

  private killGroup(signal: NodeJS.Signals) {
    const c = this.child;
    if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return;
    try { if (process.platform !== "win32") process.kill(-c.pid, signal); else c.kill(signal); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") c.kill(signal); }
  }

  terminate() { this.killGroup("SIGKILL"); }
  async stop() {
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    const closed = new Promise<void>((r) => c.once("close", () => r()));
    const force = setTimeout(() => this.terminate(), 1000).unref();
    try { this.killGroup("SIGTERM"); await closed; } finally { clearTimeout(force); this.rl?.close(); }
  }
}

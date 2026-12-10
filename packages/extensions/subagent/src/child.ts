import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
  type AgentToolResult,
  type InlineExtension,
  type JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

type Usage = NonNullable<AgentToolResult<unknown>["usage"]>;
const WALL_MS = 600_000, IDLE_MS = 180_000, POOL_IDLE_MS = 300_000;
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
export function addUsage(t: Usage, n: Partial<Usage>) {
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) t[k] += n[k] ?? 0;
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) t.cost[k] += n.cost?.[k] ?? 0;
  if (n.reasoning !== undefined) t.reasoning = (t.reasoning ?? 0) + n.reasoning;
}
export class ChildRunError extends Error { constructor(message: string, readonly usage: Usage) { super(message); } }

export function boundedText(text: string, limit = 48_000): string {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let bytes = 0, out = "";
  for (const ch of text) { const n = Buffer.byteLength(ch, "utf8"); if (bytes + n > limit) break; bytes += n; out += ch; }
  return out + "…";
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, sig); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH" && child.exitCode === null && child.signalCode === null) {
        try { child.kill(sig); } catch { /* ignore */ }
      }
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill(sig); } catch { /* ignore */ }
}

export interface ChildOptions {
  cli: string; cwd: string; args: string[]; env: NodeJS.ProcessEnv; maxTurns: number; signal?: AbortSignal; log?: string; wallTimeoutMs?: number; idleTimeoutMs?: number;
  onActivity?: (text: string) => void; onEntry?: (entry: Extract<JsonAgentSessionEvent, { type: "entry_appended" }>["entry"]) => void;
}
export interface WarmStepRequest {
  cwd: string; agentDir: string; trusted: boolean; taskId: string; stepId: string; stepDir: string;
  tools: string[]; model?: string; rolePrompt: string; prompt: string; maxTurns: number; probeOnly?: boolean;
}

function handleLine(line: string, st: { turns: number; summary: string; usage: Usage }, opts: Pick<ChildOptions, "maxTurns" | "onActivity" | "onEntry">, stop: (e: Error) => void, fd?: number): { ok?: boolean; error?: string } | undefined {
  if (fd !== undefined) writeSync(fd, line + "\n");
  let ev: JsonAgentSessionEvent | { type: "rspi_worker_done"; ok?: boolean; error?: string };
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "rspi_worker_done") return ev;
  if (ev.type === "turn_start" && ++st.turns > opts.maxTurns) stop(new Error("超过角色最大轮数"));
  if (ev.type === "entry_appended") opts.onEntry?.(ev.entry);
  if (ev.type === "tool_execution_start") opts.onActivity?.(ev.toolName);
  if (ev.type === "message_end" && ev.message.role === "assistant") {
    const m = ev.message; if (m.usage) addUsage(st.usage, m.usage);
    if (m.stopReason === "error" || m.stopReason === "aborted") stop(new Error(m.errorMessage || "子任务执行失败"));
    const txt = m.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"); if (txt) st.summary = boundedText(txt);
  }
}

async function withLifecycle(opts: Pick<ChildOptions, "signal" | "log" | "wallTimeoutMs" | "idleTimeoutMs">, onStop: (e: Error) => void, run: (c: { state: { turns: number; summary: string; usage: Usage }; fd?: number; resetIdle: () => void; stop: (e: Error) => void; fail: () => Error | undefined }) => Promise<void>, allowEmpty = false) {
  opts.signal?.throwIfAborted();
  let fd: number | undefined, fail: Error | undefined, wall: NodeJS.Timeout | undefined, idle: NodeJS.Timeout | undefined;
  const state = { turns: 0, summary: "", usage: emptyUsage() };
  const stop = (e: Error) => { if (!fail) { fail = e; onStop(e); } };
  const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => stop(new Error("子任务空闲超时")), opts.idleTimeoutMs ?? IDLE_MS).unref(); };
  const onAbort = () => stop(new Error("子任务已中止"));
  try {
    if (opts.log) fd = openSync(opts.log, "wx", 0o600);
    opts.signal?.addEventListener("abort", onAbort, { once: true }); if (opts.signal?.aborted) onAbort();
    wall = setTimeout(() => stop(new Error("子任务执行超时")), opts.wallTimeoutMs ?? WALL_MS).unref(); resetIdle();
    await run({ state, fd, resetIdle, stop, fail: () => fail });
    if (fail) throw fail;
    if (!allowEmpty && !state.summary) throw new Error("子进程未返回完成摘要");
    return { summary: state.summary, tokens: state.usage.totalTokens, usage: state.usage };
  } catch (e) { throw new ChildRunError(e instanceof Error ? e.message : String(e), state.usage); }
  finally { opts.signal?.removeEventListener("abort", onAbort); clearTimeout(wall); clearTimeout(idle); if (fd !== undefined) closeSync(fd); }
}

export async function runChild(options: ChildOptions) {
  let child: ChildProcess | undefined, force: NodeJS.Timeout | undefined, lines: ReturnType<typeof createInterface> | undefined, stderr = "", closed = false;
  try {
    return await withLifecycle(options, () => { if (child) { killGroup(child, "SIGTERM"); force = setTimeout(() => killGroup(child!, "SIGKILL"), 5000).unref(); } }, async ({ state, fd, resetIdle, stop, fail }) => {
      child = spawn(process.execPath, [options.cli, ...options.args], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
      child.once("close", () => { closed = true; clearTimeout(force); });
      child.stderr!.setEncoding("utf8").on("data", (c: string) => { stderr = (stderr + c).slice(-4096); resetIdle(); });
      lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      lines.on("line", (l) => { resetIdle(); try { handleLine(l, state, options, stop, fd); } catch (e) { stop(e instanceof Error ? e : new Error(String(e))); } });
      const code = await new Promise<number | null>((res, rej) => { child!.once("error", rej); child!.once("close", res); });
      if (!fail() && (code !== 0 || !state.summary)) throw new Error(stderr.trim() || "子进程未返回完成摘要");
    }, true);
  } finally { if (!child?.pid || closed) clearTimeout(force); lines?.close(); }
}

interface WarmWorker {
  proc: ChildProcess;
  rl: ReturnType<typeof createInterface>;
  idle?: NodeJS.Timeout;
  busy: boolean;
  dead: boolean;
  closed: boolean;
  stderr: string;
}
export class SubagentWorkerPool {
  private workers: WarmWorker[] = [];
  private exitHooked = false;
  private readonly onExit = () => this.close();
  constructor(private readonly idleMs = POOL_IDLE_MS) {}
  static canUseWarmPool(cli: string): boolean {
    if (process.env.RSPI_SUBAGENT_WARM_POOL === "0" || !cli) return false;
    try { return existsSync(join(dirname(realpathSync(cli)), "SYSTEM.md")); } catch { return false; }
  }
  private hookExit() {
    if (this.exitHooked) return;
    this.exitHooked = true;
    process.once("exit", this.onExit);
  }
  private unhookExit() {
    if (!this.exitHooked || this.workers.length) return;
    this.exitHooked = false;
    process.off("exit", this.onExit);
  }
  private retire(w: WarmWorker) {
    const wasDead = w.dead;
    w.dead = true;
    clearTimeout(w.idle);
    w.idle = undefined;
    this.workers = this.workers.filter((x) => x !== w);
    this.unhookExit();
    w.rl.close();
    try { w.proc.stdin?.end(); } catch { /* ignore */ }
    if (!w.closed && !wasDead) {
      killGroup(w.proc, "SIGTERM");
      const force = setTimeout(() => { if (!w.closed) killGroup(w.proc, "SIGKILL"); }, 5000).unref();
      w.proc.once("close", () => clearTimeout(force));
    } else if (!w.closed) {
      killGroup(w.proc, "SIGTERM");
    }
    w.proc.unref();
  }
  private spawnWorker(cli: string, cwd: string, signal?: AbortSignal): Promise<WarmWorker> {
    if (signal?.aborted) return Promise.reject(new Error("子任务已中止"));
    return new Promise((res, rej) => {
      const proc = spawn(process.execPath, [cli, "__subagent-worker"], { cwd, env: { ...process.env, RSPI_SUBAGENT: "1" }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
      const w: WarmWorker = { proc, rl, busy: true, dead: false, closed: false, stderr: "" };
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        rl.off("line", onL);
        signal?.removeEventListener("abort", onAbort);
        if (err) rej(err); else res(w);
      };
      proc.stdin?.on("error", () => { /* handled via write callback / exit */ });
      proc.stderr?.setEncoding("utf8").on("data", (c: string) => { w.stderr = (w.stderr + c).slice(-4096); });
      proc.once("close", () => { w.closed = true; });
      const onAbort = () => { this.retire(w); finish(new Error("子任务已中止")); };
      signal?.addEventListener("abort", onAbort, { once: true });
      const t = setTimeout(() => { this.retire(w); finish(new Error("子智能体工作进程启动超时")); }, 15_000).unref();
      const onL = (l: string) => { try { if (JSON.parse(l).type === "rspi_worker_ready") finish(); } catch { /* ignore */ } };
      rl.on("line", onL);
      proc.once("error", (e) => {
        w.dead = true; clearTimeout(w.idle); w.idle = undefined;
        this.workers = this.workers.filter((x) => x !== w); this.unhookExit(); rl.close();
        finish(e);
      });
      proc.once("exit", (code, sig) => {
        w.dead = true; clearTimeout(w.idle); w.idle = undefined;
        this.workers = this.workers.filter((x) => x !== w); this.unhookExit(); rl.close();
        finish(new Error(w.stderr.trim() || `子智能体工作进程启动失败 (${sig ?? code ?? "unknown"})`));
      });
      this.workers.push(w);
      this.hookExit();
    });
  }
  async run(cli: string, req: WarmStepRequest, opts: Pick<ChildOptions, "signal" | "log" | "onActivity" | "onEntry" | "wallTimeoutMs" | "idleTimeoutMs">) {
    opts.signal?.throwIfAborted();
    let w = this.workers.find((x) => !x.busy && !x.dead);
    if (w) { clearTimeout(w.idle); w.idle = undefined; w.busy = true; w.stderr = ""; }
    else w = await this.spawnWorker(cli, req.cwd, opts.signal);
    try {
      return await withLifecycle(opts, () => this.retire(w!), ({ state, fd, resetIdle, stop, fail }) => new Promise<void>((res, rej) => {
        let finished = false;
        const done = () => { w!.rl.off("line", onL); w!.proc.off("exit", onX); w!.proc.off("error", onE); };
        const finish = (err?: Error) => { if (finished) return; finished = true; done(); err ? rej(err) : res(); };
        const onX = () => finish(fail() ?? new Error(w!.stderr.trim() || "子智能体工作进程异常退出"));
        const onE = (e: Error) => finish(fail() ?? e);
        const onL = (l: string) => {
          resetIdle();
          try {
            const fin = handleLine(l, state, { maxTurns: req.maxTurns, onActivity: opts.onActivity, onEntry: opts.onEntry }, stop, fd);
            if (fin) finish(fin.ok ? undefined : new Error(fin.error || "子任务执行失败"));
          } catch (e) { stop(e instanceof Error ? e : new Error(String(e))); }
        };
        w!.rl.on("line", onL); w!.proc.once("exit", onX); w!.proc.once("error", onE);
        if (w!.dead || !w!.proc.stdin || w!.proc.stdin.destroyed) return finish(new Error(w!.stderr.trim() || "子智能体工作进程不可用"));
        w!.proc.stdin.write(JSON.stringify(req) + "\n", (err) => { if (err) finish(fail() ?? err); });
      }), !!req.probeOnly);
    } catch (e) { this.retire(w); throw e; }
    finally { if (!w.dead) { w.busy = false; w.idle = setTimeout(() => this.retire(w!), this.idleMs).unref(); } }
  }
  close() { for (const w of [...this.workers]) this.retire(w); this.unhookExit(); }
}

const FORWARDED_EVENTS = new Set(["turn_start", "entry_appended", "tool_execution_start", "message_end"]);

export async function runSubagentWorker(extensionFactories: InlineExtension[]) {
  process.env.RSPI_SUBAGENT = "1";
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const rawStderrWrite = process.stderr.write.bind(process.stderr);
  const originalStdoutWrite = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void), callback?: (err?: Error | null) => void) => {
    if (typeof encodingOrCallback === "function") return rawStderrWrite(chunk, encodingOrCallback);
    return encodingOrCallback ? rawStderrWrite(chunk, encodingOrCallback, callback) : rawStderrWrite(chunk, callback);
  }) as typeof process.stdout.write;
  const send = (line: string) => rawStdoutWrite(line + "\n");
  const workerExtensions: InlineExtension[] = [
    { name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
    { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
    { name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true },
    ...extensionFactories,
  ];
  try {
    send('{"type":"rspi_worker_ready"}');
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let req: WarmStepRequest; try { req = JSON.parse(line); } catch { continue; }
      let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
      let services: Awaited<ReturnType<typeof createAgentSessionServices>> | undefined;
      let unsub: (() => void) | undefined;
      let bound = false;
      let doneMsg: { type: "rspi_worker_done"; ok: boolean; error?: string } = { type: "rspi_worker_done", ok: true };
      try {
        Object.assign(process.env, { PI_CODING_AGENT_DIR: req.agentDir, RSPI_TASK_ID: req.taskId, RSPI_STEP_ID: req.stepId, RSPI_STEP_DIR: req.stepDir });
        process.chdir(req.cwd);
        const settingsManager = SettingsManager.create(req.cwd, req.agentDir, { projectTrusted: req.trusted });
        const modelRuntime = await ModelRuntime.create({ authPath: join(req.agentDir, "auth.json"), modelsPath: join(req.agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
        services = await createAgentSessionServices({
          cwd: req.cwd,
          agentDir: req.agentDir,
          settingsManager,
          modelRuntime,
          resourceLoaderOptions: { extensionFactories: workerExtensions, appendSystemPrompt: [req.rolePrompt], noThemes: true },
        });
        let model, thinkingLevel;
        if (req.model) {
          const resolved = resolveCliModel({ cliModel: req.model, modelRuntime: services.modelRuntime });
          if (resolved.error) throw new Error(resolved.error);
          model = resolved.model;
          thinkingLevel = resolved.thinkingLevel;
        }
        session = (await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(req.cwd), model, thinkingLevel, tools: req.tools })).session;
        unsub = session.subscribe((ev) => { if (FORWARDED_EVENTS.has(ev.type)) send(JSON.stringify(ev)); });
        bound = true;
        await session.bindExtensions({ mode: "json" });
        if (req.probeOnly) {
          send(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ tools: session.getActiveToolNames(), stepDir: process.env.RSPI_STEP_DIR, append: services.resourceLoader.getAppendSystemPrompt(), model: session.model ? `${session.model.provider}/${session.model.id}` : undefined, thinkingLevel: session.thinkingLevel }) }], usage: emptyUsage() } }));
        } else {
          await session.prompt(req.prompt);
        }
      } catch (e) {
        doneMsg = { type: "rspi_worker_done", ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        unsub?.();
        if (session) {
          try { await session.abort(); } catch { /* ignore */ }
          if (bound && session.extensionRunner.hasHandlers("session_shutdown")) {
            try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } catch { /* ignore */ }
          }
          try { session.dispose(); } catch { /* ignore */ }
        }
        try { await services?.modelRuntime.settleCredentialWrites(); } catch { /* ignore */ }
      }
      send(JSON.stringify(doneMsg));
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
  }
}

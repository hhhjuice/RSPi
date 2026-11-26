import { spawn } from "node:child_process";
import { openSync, closeSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import type { AgentToolResult, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

type Usage = NonNullable<AgentToolResult<unknown>["usage"]>;

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
export function addUsage(target: Usage, next: Partial<Usage>) {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const)
    target[key] += next[key] ?? 0;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
    target.cost[key] += next.cost?.[key] ?? 0;
  if (next.reasoning !== undefined) target.reasoning = (target.reasoning ?? 0) + next.reasoning;
}
export class ChildRunError extends Error {
  constructor(
    message: string,
    readonly usage: Usage,
  ) {
    super(message);
  }
}

function bounded(text: string) {
  const bytes = Buffer.from(text);
  return bytes.length <= 48_000 ? text : bytes.subarray(0, 48_000).toString("utf8") + "…";
}

interface ChildOptions {
  cli: string;
  cwd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  maxTurns: number;
  signal?: AbortSignal;
  log?: string;
  onActivity?: (text: string) => void;
  onEntry?: (entry: Extract<JsonAgentSessionEvent, { type: "entry_appended" }>["entry"]) => void;
}

export async function runChild(options: ChildOptions) {
  const { cwd, cli, args, signal, log } = options;
  signal?.throwIfAborted();
  const fd = log ? openSync(log, "wx", 0o600) : undefined;
  const child = spawn(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const usage = emptyUsage();
  let summary = "",
    stderr = "",
    turns = 0,
    failure: Error | undefined,
    force: NodeJS.Timeout | undefined;
  function stop(error: Error) {
    if (failure) return;
    failure = error;
    child.kill("SIGTERM");
    force = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  }
  const abort = () => stop(new Error("子任务已中止"));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line: string) => {
    try {
      if (fd !== undefined) writeSync(fd, line + "\n");
      let event: JsonAgentSessionEvent;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      } // Pi startup notices can precede JSON events.
      if (event.type === "turn_start" && ++turns > options.maxTurns) stop(new Error("超过角色最大轮数"));
      if (event.type === "entry_appended") options.onEntry?.(event.entry);
      if (event.type === "tool_execution_start") options.onActivity?.(event.toolName);
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const msg = event.message;
      if (msg.usage) addUsage(usage, msg.usage);
      if (msg.stopReason === "error" || msg.stopReason === "aborted")
        stop(new Error(msg.errorMessage || "子任务执行失败"));
      const text = msg.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
      if (text) summary = bounded(text);
    } catch (e) {
      stop(e instanceof Error ? e : new Error(String(e)));
    }
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (failure) throw failure;
    if (code !== 0 || !summary) throw new Error(stderr.trim() || "子进程未返回完成摘要");
    return { summary, tokens: usage.totalTokens, usage };
  } catch (error) {
    throw new ChildRunError(error instanceof Error ? error.message : String(error), usage);
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(force);
    lines.close();
    if (fd !== undefined) closeSync(fd);
  }
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory, ExtensionToolContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { closeLedgers } from "@rspi/core";
import { vi } from "vitest";

type Execute = (id: string, args: unknown, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionToolContext) => Promise<{ content: unknown[]; details: unknown }>;
type Handler = (event: unknown, ctx: ExtensionToolContext) => unknown;

export function makeTempDirs() {
  const dirs: string[] = [];
  return {
    create: (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; },
    clean: () => { closeLedgers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); },
  };
}

export function extensionHarness(factory: ExtensionFactory | ExtensionFactory[], cwd: string) {
  const entries: SessionEntry[] = [], tools = new Map<string, Execute>(), toolSchemas = new Map<string, unknown>();
  const handlers = new Map<string, Handler[]>(), commands = new Map<string, (args: string, ctx: ExtensionToolContext) => Promise<void>>();
  const annotations = new Map<string, ReturnType<ExtensionAPI["getAllTools"]>[number]["annotations"]>();
  const api = {
    registerTool(t: { name: string; parameters?: unknown; execute: Execute }) { tools.set(t.name, t.execute); toolSchemas.set(t.name, t.parameters); },
    registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionToolContext) => Promise<void> }) { commands.set(name, cmd.handler); },
    on(name: string, fn: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    appendEntry(customType: string, data: unknown) { entries.push({ id: String(entries.length + 1), parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), type: "custom", customType, data }); },
    getActiveTools: () => [], getAllTools: () => Array.from(annotations, ([name, a]) => ({ name, annotations: a })), setActiveTools: vi.fn(), sendUserMessage: vi.fn(),
  };
  const ui = { select: vi.fn(async () => "执行"), confirm: vi.fn(async () => true), notify: vi.fn(), setStatus: vi.fn() };
  const ctx = { cwd, hasUI: true, mode: "rpc", isProjectTrusted: () => false, isIdle: () => true, ui, sessionManager: { getBranch: () => entries.slice(), getEntries: () => entries.slice(), getSessionId: () => "session", getLeafId: () => entries.at(-1)?.id } } as unknown as ExtensionToolContext;
  for (const install of Array.isArray(factory) ? factory : [factory]) install(api as unknown as ExtensionAPI);
  return {
    entries, ctx, ui, tools, toolSchemas, commands, annotations, sendUserMessage: api.sendUserMessage, writer: { appendEntry: api.appendEntry },
    run: (name: string, args: unknown) => tools.get(name)!("call", args, undefined, undefined, ctx),
    async emit(name: string, event: unknown) {
      let res: unknown;
      for (const fn of handlers.get(name) ?? []) { const val = await fn(event, ctx); res = val ?? res; if (name === "tool_call" && (val as { block?: boolean } | undefined)?.block) break; }
      return res;
    },
    command: (name: string, args = "") => commands.get(name)!(args, ctx),
  };
}

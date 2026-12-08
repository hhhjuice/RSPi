import type { ExtensionAPI, ExtensionFactory, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

type Execute = (
  id: string,
  args: unknown,
  signal: AbortSignal | undefined,
  update: undefined,
  ctx: ExtensionToolContext,
) => Promise<{ content: unknown[]; details: unknown }>;

export function extensionHarness(factory: ExtensionFactory | ExtensionFactory[], cwd: string) {
  const entries: SessionEntry[] = [];
  const tools = new Map<string, Execute>();
  const toolSchemas = new Map<string, unknown>();
  type Handler = (event: unknown, ctx: ExtensionToolContext) => unknown;
  const handlers = new Map<string, Handler[]>();
  const annotations = new Map<string, ReturnType<ExtensionAPI["getAllTools"]>[number]["annotations"]>();
  const commands = new Map<string, (args: string, ctx: ExtensionToolContext) => Promise<void>>();
  const api = {
    registerTool(tool: { name: string; parameters?: unknown; execute: Execute }) {
      tools.set(tool.name, tool.execute);
      toolSchemas.set(tool.name, tool.parameters);
    },
    registerCommand(
      name: string,
      cmd: { handler: (args: string, ctx: ExtensionToolContext) => Promise<void> },
    ) {
      commands.set(name, cmd.handler);
    },
    on(name: string, fn: Handler) {
      const listeners = handlers.get(name) ?? [];
      listeners.push(fn);
      handlers.set(name, listeners);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({
        id: String(entries.length + 1),
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        type: "custom",
        customType,
        data,
      });
    },
    getActiveTools: () => [],
    getAllTools: () => Array.from(annotations, ([name, annotations]) => ({ name, annotations })),
    setActiveTools: vi.fn(),
    sendUserMessage: vi.fn(),
  };
  const ui = {
    select: vi.fn(async () => "执行"),
    confirm: vi.fn(async () => true),
    notify: vi.fn(),
    setStatus: vi.fn(),
  };
  const ctx = {
    cwd,
    hasUI: true,
    mode: "rpc",
    isProjectTrusted: () => false,
    isIdle: () => true,
    ui,
    sessionManager: {
      getBranch: () => entries.slice(),
      getEntries: () => entries.slice(),
      getSessionId: () => "session",
      getLeafId: () => entries.at(-1)?.id,
    },
  } as unknown as ExtensionToolContext;
  for (const install of Array.isArray(factory) ? factory : [factory]) install(api as unknown as ExtensionAPI);
  return {
    entries,
    ctx,
    ui,
    tools,
    toolSchemas,
    commands,
    annotations,
    sendUserMessage: api.sendUserMessage,
    writer: { appendEntry: api.appendEntry },
    run: (name: string, args: unknown) => tools.get(name)!("call", args, undefined, undefined, ctx),
    async emit(name: string, event: unknown) {
      let result: unknown;
      for (const handler of handlers.get(name) ?? []) {
        const value = await handler(event, ctx);
        result = value ?? result;
        if (name === "tool_call" && (value as { block?: boolean } | undefined)?.block) break;
      }
      return result;
    },
    command: (name: string, args = "") => commands.get(name)!(args, ctx),
  };
}

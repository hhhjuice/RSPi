import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, ledgerPath, openDatabase } from "@rspi/core";
import { projectDirectory, writeProjectFile } from "@rspi/core/paths";
import { reflectOnShutdown } from "./reflection.js";
import { backfillHistory, indexEntries, searchHistory } from "./history.js";
import { Type } from "typebox";

const projectNames = ["project.md", "datasets.md", "lessons.md"] as const;
const globalNames = ["user.md", "lessons.md"] as const;
const scope = Type.Optional(Type.Unsafe<"project" | "global">({ type: "string", enum: ["project", "global"] }));
const file = Type.Unsafe<"project.md" | "datasets.md" | "lessons.md" | "user.md">({
  type: "string",
  enum: ["project.md", "datasets.md", "lessons.md", "user.md"],
});
const required = Type.String({ minLength: 1 });

function location(cwd: string, name: string, global: boolean) {
  const names: readonly string[] = global ? globalNames : projectNames;
  if (!names.includes(name)) throw new Error("未知的记忆文件");
  return { base: global ? getAgentDir() : cwd, path: join(global ? "memory" : ".pi/rspi/memory", name) };
}

function readMemory(cwd: string, name: string, global: boolean): string {
  const { base, path } = location(cwd, name, global);
  if (!existsSync(base)) return "";
  const root = realpathSync(base);
  const full = join(root, path);
  try {
    if (realpathSync(full) !== full) throw new Error("记忆文件包含符号链接");
    return readFileSync(full, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

function editSection(content: string, title: string, body: string, replace: boolean) {
  if (/[\r\n]/.test(title)) throw new Error("标题必须为单行");
  const lines = content.trimEnd().split("\n");
  const start = lines.indexOf("## " + title);
  if (start < 0) return [content.trimEnd(), "## " + title, body].filter(Boolean).join("\n\n") + "\n";
  let end = start + 1;
  while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++;
  lines.splice(replace ? start + 1 : end, replace ? end - start - 1 : 0, "", body, "");
  return lines.join("\n").trimEnd() + "\n";
}

function search(cwd: string, query: string) {
  const results: Array<{
    file?: string;
    scope?: string;
    sessionId?: string;
    entryId?: string;
    text: string;
  }> = [];
  const needle = query.trim().toLowerCase();
  if (!needle) throw new Error("请输入检索词");
  for (const global of [false, true])
    for (const name of global ? globalNames : projectNames) {
      for (const line of readMemory(cwd, name, global).split("\n")) {
        if (line.toLowerCase().includes(needle))
          results.push({ scope: global ? "global" : "project", file: name, text: line.slice(0, 500) });
        if (results.length === 40) return results;
      }
    }
  results.push(...searchHistory(cwd, needle, 40 - results.length));
  return results;
}

function saveSection(
  cwd: string,
  name: string,
  global: boolean,
  title: string,
  body: string,
  replace: boolean,
  marker?: string,
) {
  const { base, path } = location(cwd, name, global);
  if (global) mkdirSync(base, { recursive: true, mode: 0o700 });
  const state = projectDirectory(base, global ? "memory" : ".pi/rspi");
  const db = openDatabase(global ? join(state, "index.db") : ledgerPath(cwd));
  try {
    db.exec("BEGIN IMMEDIATE");
    const prior = readMemory(cwd, name, global);
    if (marker && prior.includes(marker)) return false;
    writeProjectFile(base, path, editSection(prior, title, body, replace));
    db.exec("COMMIT");
    return true;
  } finally {
    db.close();
  }
}

export default function memoryExtension(pi: ExtensionAPI) {
  let lastIndexed: string | undefined;
  let stopHistory: AbortController | undefined;
  let history: Promise<Error | undefined> = Promise.resolve(undefined);
  function index(ctx: ExtensionContext) {
    if (process.env.RSPI_SUBAGENT === "1" || !ctx.sessionManager.getSessionFile?.()) return;
    const entries = ctx.sessionManager.getEntries();
    const start = lastIndexed ? entries.findLastIndex((e) => e.id === lastIndexed) + 1 : 0;
    indexEntries(ctx.cwd, ctx.sessionManager.getSessionId(), entries.slice(start));
    lastIndexed = entries.at(-1)?.id;
  }
  pi.on("session_start", (_e, ctx) => {
    if (process.env.RSPI_SUBAGENT === "1") return;
    lastIndexed = undefined;
    stopHistory?.abort();
    stopHistory = new AbortController();
    // Startup and the first RPC get_state stay responsive. Searches await the
    // backfill when they need a complete project history.
    history = backfillHistory(ctx.cwd, stopHistory.signal).then(
      () => undefined,
      (e) => (e instanceof Error ? e : new Error(String(e))),
    );
    index(ctx);
  });
  pi.on("session_shutdown", async (event, ctx) => {
    stopHistory?.abort();
    try {
      const note = await reflectOnShutdown(ctx, event.reason, () => readMemory(ctx.cwd, "lessons.md", false));
      if (note && saveSection(ctx.cwd, "lessons.md", false, note.title, note.text, true, note.marker)) {
        pi.appendEntry("rspi-memory", { path: "lessons.md", scope: "project" });
      }
    } catch {
      /* Optional reflection must never prevent session shutdown. */
    }
  });
  // Pi appends messages after message_end. turn_end and agent_settled see the durable entry IDs.
  pi.on("turn_end", (_e, ctx) => index(ctx));
  pi.on("agent_settled", (_e, ctx) => index(ctx));
  pi.on("before_agent_start", (e, ctx) => {
    const lines: string[] = [];
    for (const global of [false, true])
      for (const name of global ? globalNames : projectNames) {
        const headings = readMemory(ctx.cwd, name, global)
          .split("\n")
          .filter((s) => /^#{1,3} /.test(s));
        if (headings.length)
          lines.push((global ? "global/" : "project/") + name + ": " + headings.join(" · "));
      }
    if (lines.length) e.systemPromptOptions.sections.rspi_memory = lines.join("\n").slice(0, 4000);
  });
  pi.registerTool({
    name: "memory_view",
    label: "查看记忆",
    description: "Read a project or global Markdown memory file.",
    parameters: Type.Object({ file, scope }),
    async execute(_id, args, _sig, _update, ctx) {
      const text = readMemory(ctx.cwd, args.file, args.scope === "global");
      return { content: [{ type: "text", text }], details: { file: args.file } };
    },
  });
  pi.registerTool({
    name: "memory_search",
    label: "检索记忆",
    description: "Search memory files and indexed project conversation history.",
    parameters: Type.Object({ query: required }),
    async execute(_id, args, _sig, _update, ctx) {
      const error = await history;
      if (error) throw error;
      const hits = search(ctx.cwd, args.query);
      return { content: [{ type: "text", text: JSON.stringify(hits) }], details: { hits } };
    },
  });
  if (process.env.RSPI_SUBAGENT === "1") return;
  pi.registerTool({
    name: "memory_write",
    label: "写入记忆",
    description: "Append to or replace a named Markdown heading, with provenance.",
    parameters: Type.Object({
      scope,
      file,
      title: required,
      text: required,
      source: required,
      mode: Type.Optional(Type.Unsafe<"append" | "replace">({ type: "string", enum: ["append", "replace"] })),
    }),
    executionMode: "sequential",
    async execute(_id, args, _sig, _update, ctx) {
      const global = args.scope === "global";
      const body =
        args.text.trim() + "\n\n来源 " + args.source + " · " + new Date().toISOString().slice(0, 10);
      saveSection(ctx.cwd, args.file, global, args.title.trim(), body, args.mode === "replace");
      pi.appendEntry("rspi-memory", { path: args.file, scope: args.scope ?? "project" });
      return { content: [{ type: "text", text: "已保存 " + args.file }], details: { path: args.file } };
    },
  });
  pi.registerCommand("memory", {
    description: "查看或编辑项目记忆",
    handler: async (args, ctx) => {
      const name = args.trim() || "project.md";
      const current = readMemory(ctx.cwd, name, false);
      if (!ctx.hasUI) return;
      const updated = await ctx.ui.editor("项目记忆 " + name, current);
      if (updated !== undefined && updated !== current) {
        writeProjectFile(ctx.cwd, location(ctx.cwd, name, false).path, updated);
        pi.appendEntry("rspi-memory", { path: name });
      }
    },
  });
}

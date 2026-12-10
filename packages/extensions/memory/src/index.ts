import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, ledgerPath, stringEnum, toolJson, withTx } from "@rspi/core";
import { projectDirectory, writeProjectFile } from "@rspi/core/paths";
import { Type } from "typebox";
import { backfillHistory, indexEntries, searchHistory } from "./history.js";
import { reflectOnShutdown } from "./reflection.js";

const PROJ = ["project.md", "datasets.md", "lessons.md"] as const, GLOB = ["user.md", "lessons.md"] as const;
const scope = Type.Optional(stringEnum(["project", "global"] as const)), file = stringEnum(["project.md", "datasets.md", "lessons.md", "user.md"] as const), req = Type.String({ minLength: 1 });
const headCache = new Map<string, { sig: string; h: string[] }>();

function loc(cwd: string, name: string, global: boolean) {
  if (!(global ? (GLOB as readonly string[]) : PROJ).includes(name)) throw new Error("未知的记忆文件");
  return { base: global ? getAgentDir() : cwd, path: join(global ? "memory" : ".pi/rspi/memory", name) };
}
function readMem(cwd: string, name: string, global: boolean): string {
  const { base, path } = loc(cwd, name, global); if (!existsSync(base)) return "";
  const full = join(realpathSync(base), path);
  try { if (realpathSync(full) !== full) throw new Error("记忆文件包含符号链接"); return readFileSync(full, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""; throw e; }
}
function headings(cwd: string, name: string, global: boolean): string[] {
  const { base, path } = loc(cwd, name, global); if (!existsSync(base)) return [];
  const full = join(realpathSync(base), path), st = statSync(full, { bigint: true, throwIfNoEntry: false }); if (!st) return [];
  const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, hit = headCache.get(full);
  if (hit?.sig === sig) return hit.h;
  const h = readMem(cwd, name, global).split("\n").filter((s) => /^#{1,3} /.test(s));
  if (headCache.size > 32) headCache.clear(); headCache.set(full, { sig, h }); return h;
}
function editSection(content: string, title: string, body: string, replace: boolean) {
  if (/[\r\n]/.test(title)) throw new Error("标题必须为单行");
  const lines = content.trimEnd().split("\n"), start = lines.indexOf("## " + title);
  if (start < 0) return [content.trimEnd(), "## " + title, body].filter(Boolean).join("\n\n") + "\n";
  let end = start + 1; while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++;
  lines.splice(replace ? start + 1 : end, replace ? end - start - 1 : 0, "", body, "");
  return lines.join("\n").trimEnd() + "\n";
}
const LOCK_TIMEOUT_MS = 5000, LOCK_STALE_MS = 10_000;
async function withLockFile<T>(lockPath: string, fn: () => T): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delay = 5;
  for (;;) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      const own = fstatSync(fd, { bigint: true });
      try { writeFileSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
      try { return fn(); } finally {
        const cur = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
        if (cur && cur.dev === own.dev && cur.ino === own.ino) try { unlinkSync(lockPath); } catch { /* ignore */ }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = lstatSync(lockPath, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) throw new Error("记忆锁文件包含符号链接");
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) { try { unlinkSync(lockPath); } catch { /* ignore */ } continue; }
      if (Date.now() >= deadline) throw new Error("获取全局记忆写锁超时");
      await new Promise((r) => setTimeout(r, delay + Math.random() * 5));
      delay = Math.min(delay * 1.5, 50);
    }
  }
}

async function writeMem(cwd: string, name: string, global: boolean, fn: (prior: string) => string | false): Promise<boolean> {
  const { base, path } = loc(cwd, name, global);
  const apply = () => { const next = fn(readMem(cwd, name, global)); if (next === false) return false; writeProjectFile(base, path, next); return true; };
  if (global) { mkdirSync(base, { recursive: true, mode: 0o700 }); const dir = projectDirectory(base, "memory"); return withLockFile(join(dir, ".write.lock"), apply); }
  projectDirectory(base, ".pi/rspi"); return withTx(ledgerPath(cwd), apply);
}

export default function memoryExtension(pi: ExtensionAPI) {
  let lastIdx = 0, lastId: string | undefined, stopHistory: AbortController | undefined, history: Promise<void> | undefined;
  const startBackfill = (cwd: string) => {
    stopHistory?.abort(); stopHistory = new AbortController();
    const run = backfillHistory(cwd, stopHistory.signal).catch((e) => { if (history === run) history = undefined; throw e; });
    return (history = run);
  };
  const index = (ctx: ExtensionContext) => {
    if (process.env.RSPI_SUBAGENT === "1" || !ctx.sessionManager.getSessionFile?.()) return;
    const entries = ctx.sessionManager.getEntries();
    if (!entries.length || (lastId && entries.at(-1)?.id === lastId && entries.length === lastIdx)) return;
    const start = lastId ? (entries[lastIdx - 1]?.id === lastId ? lastIdx : entries.findLastIndex((e) => e.id === lastId) + 1) : 0;
    if (start < entries.length) indexEntries(ctx.cwd, ctx.sessionManager.getSessionId(), entries.slice(start));
    lastIdx = entries.length; lastId = entries.at(-1)?.id;
  };

  pi.on("session_start", (_e, ctx) => { if (process.env.RSPI_SUBAGENT === "1") return; lastIdx = 0; lastId = undefined; startBackfill(ctx.cwd).catch(() => {}); index(ctx); });
  pi.on("session_shutdown", async (e, ctx) => {
    stopHistory?.abort();
    try { const note = await reflectOnShutdown(ctx, e.reason, () => readMem(ctx.cwd, "lessons.md", false)); if (note && await writeMem(ctx.cwd, "lessons.md", false, (p) => (p.includes(note.marker) ? false : editSection(p, note.title, note.text, true)))) pi.appendEntry("rspi-memory", { path: "lessons.md", scope: "project" }); } catch { /* ignore */ }
  });
  pi.on("turn_end", (_e, ctx) => index(ctx));
  pi.on("agent_settled", (_e, ctx) => index(ctx));
  pi.on("before_agent_start", (e, ctx) => {
    const lines = [false, true].flatMap((g) => (g ? GLOB : PROJ).flatMap((n) => { const h = headings(ctx.cwd, n, g); return h.length ? [`${g ? "global/" : "project/"}${n}: ${h.join(" · ")}`] : []; }));
    if (lines.length) e.systemPromptOptions.sections.rspi_memory = lines.join("\n").slice(0, 4000);
  });

  pi.registerTool({ name: "memory_view", label: "查看记忆", description: "Read a project or global Markdown memory file.", parameters: Type.Object({ file, scope }), async execute(_id, a, _s, _u, ctx) { return toolJson({ file: a.file }, readMem(ctx.cwd, a.file, a.scope === "global")); } });
  pi.registerTool({ name: "memory_search", label: "检索记忆", description: "Search memory files and indexed project conversation history.", parameters: Type.Object({ query: req }), async execute(_id, a, _s, _u, ctx) {
    await (history ?? startBackfill(ctx.cwd));
    const needle = a.query.trim().toLowerCase(); if (!needle) throw new Error("请输入检索词");
    const hits: Array<{ file?: string; scope?: string; sessionId?: string; entryId?: string; text: string }> = [];
    for (const g of [false, true]) for (const n of g ? GLOB : PROJ) for (const l of readMem(ctx.cwd, n, g).split("\n")) {
      if (l.toLowerCase().includes(needle)) hits.push({ scope: g ? "global" : "project", file: n, text: l.slice(0, 500) });
      if (hits.length === 40) return toolJson({ hits }, JSON.stringify(hits));
    }
    hits.push(...searchHistory(ctx.cwd, needle, 40 - hits.length));
    return toolJson({ hits }, JSON.stringify(hits));
  } });
  if (process.env.RSPI_SUBAGENT === "1") return;
  pi.registerTool({ name: "memory_write", label: "写入记忆", description: "Append to or replace a named Markdown heading, with provenance.", executionMode: "sequential", parameters: Type.Object({ scope, file, title: req, text: req, source: req, mode: Type.Optional(stringEnum(["append", "replace"] as const)) }),
    async execute(_id, a, _s, _u, ctx) { await writeMem(ctx.cwd, a.file, a.scope === "global", (p) => editSection(p, a.title.trim(), `${a.text.trim()}\n\n来源 ${a.source} · ${new Date().toISOString().slice(0, 10)}`, a.mode === "replace")); pi.appendEntry("rspi-memory", { path: a.file, scope: a.scope ?? "project" }); return toolJson({ path: a.file }, "已保存 " + a.file); } });
  pi.registerCommand("memory", { description: "查看或编辑项目记忆", handler: async (args, ctx) => {
    const name = args.trim() || "project.md", cur = readMem(ctx.cwd, name, false); if (!ctx.hasUI) return;
    const upd = await ctx.ui.editor("项目记忆 " + name, cur);
    if (upd !== undefined && upd !== cur) { await writeMem(ctx.cwd, name, false, () => upd); pi.appendEntry("rspi-memory", { path: name }); }
  } });
}

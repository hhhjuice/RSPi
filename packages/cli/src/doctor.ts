import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { hasTrustRequiringProjectResources, ProjectTrustStore, RpcClient, SettingsManager, type JsonAgentSessionEvent, type RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import { loadConfig, resolveBuiltinSystemPrompt } from "@rspi/core";
import { getProjectPaths } from "@rspi/core/paths";

interface Check { status: "ok" | "skip" | "fail"; detail: string; }
const TIMEOUT_MS = 15_000;

function isTrusted(cwd: string, agentDir: string): boolean {
  try {
    const root = realpathSync(cwd), stored = new ProjectTrustStore(agentDir).get(root);
    if (stored !== null) return stored;
    const pol = SettingsManager.create(root, agentDir, { projectTrusted: false }).getDefaultProjectTrust();
    return pol === "always" || (pol === "ask" && !(hasTrustRequiringProjectResources(root) || existsSync(getProjectPaths(root).configPath)));
  } catch { return false; }
}

export const checkConfig = (cwd: string, agentDir: string): Check => {
  const { errors } = loadConfig({ workspace: cwd, agentDir, trusted: isTrusted(cwd, agentDir) });
  return errors.length ? { status: "fail", detail: errors.join("；") } : { status: "ok", detail: "配置文件校验通过" };
};

export async function checkSystemPrompt(cliPath: string, agentDir: string): Promise<Check> {
  const legacy = join(agentDir, "APPEND_SYSTEM.md"), custom = join(agentDir, "SYSTEM.md");
  try {
    const e = await lstat(legacy); let ok = e.isFile();
    if (!ok && e.isSymbolicLink()) try { ok = (await stat(legacy)).isFile(); } catch { ok = false; }
    return { status: "skip", detail: ok ? `检测到遗留 ${legacy}，Pi 仍会将其追加到系统提示词；建议将自定义内容合并到设置页「系统提示词」后删除该文件` : `检测到异常遗留条目 ${legacy}（目录、非普通文件或失效符号链接），请手动清理该条目` };
  } catch (e) { if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  try { if ((await stat(custom)).isFile() && (await readFile(custom, "utf8")).trim()) return { status: "ok", detail: `已启用自定义系统提示词（${custom}）` }; }
  catch (e) { if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e; }
  const b = resolveBuiltinSystemPrompt(cliPath, false);
  return b.prompt ? { status: "ok", detail: "使用内置系统提示词" } : { status: "fail", detail: b.error ?? "无法读取内置系统提示词" };
}

async function checkFts(): Promise<Check> {
  const { DatabaseSync } = await import("node:sqlite"), db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(content)"); db.prepare("INSERT INTO probe VALUES (?)").run("remote sensing");
    if (!db.prepare("SELECT rowid FROM probe WHERE probe MATCH ?").get("sensing")) throw new Error("FTS5 检索未返回已写入的记录");
    return { status: "ok", detail: "FTS5 建表、写入及 MATCH 查询通过" };
  } catch (e) { if (e instanceof Error && e.message === "no such module: fts5") return { status: "skip", detail: "缺少 FTS5，新建账本使用 LIKE 检索" }; throw e; }
  finally { db.close(); }
}

async function checkRpc(cliPath: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rspi-rpc-"));
  const client = new RpcClient({ cliPath: resolve(cliPath), cwd: dir, env: { PI_CODING_AGENT_DIR: join(dir, "agent"), PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }, args: ["--offline", "--no-session", "--no-extensions", "--no-skills", "-e", join(import.meta.dirname, "doctor-probe.js")] });
  let timer: NodeJS.Timeout | undefined, entryId: string | undefined, notified = false;
  try {
    client.onEvent((ev: JsonAgentSessionEvent | RpcExtensionUIRequest) => {
      if (ev.type === "entry_appended" && ev.entry.type === "custom" && ev.entry.customType === "rspi-task") entryId = ev.entry.id;
      if (ev.type === "extension_ui_request" && ev.method === "notify" && ev.message === "rspi-doctor-probe" && typeof ev.id === "string") notified = true;
    });
    return await Promise.race([(async () => {
      await client.start(); const { sessionId } = await client.getState();
      if (!(await client.getCommands()).some((c) => c.name === "rspi-doctor-probe")) throw new Error("RPC 诊断命令未加载");
      await client.prompt("/rspi-doctor-probe"); const { entries } = await client.getEntries();
      if (!sessionId || !entryId || !entries.some((e) => e.id === entryId && e.type === "custom" && e.customType === "rspi-task" && (e.data as { taskId?: string } | undefined)?.taskId === "doctor")) throw new Error("RPC 自定义条目与回放记录不一致");
      if (!notified) throw new Error("RPC 未收到扩展 UI 通知");
      return "get_state、entry_appended (rspi-task)、get_entries 回放及 extension_ui_request (notify) 通过";
    })(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Pi RPC 探针超时")), TIMEOUT_MS).unref(); })]);
  } finally { clearTimeout(timer); try { await client.stop(); } finally { await rm(dir, { recursive: true, force: true }); } }
}

export function checkMcp(cliPath: string, cwd: string, agentDir: string): Check {
  const res = spawnSync(process.execPath, [resolve(cliPath), "mcp", "list", "--json"], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8", maxBuffer: 8 << 20, timeout: TIMEOUT_MS });
  if (res.error) throw res.error;
  if (!res.stdout.trim()) throw new Error(`Pi MCP 检查未返回结果 (exit ${res.status ?? res.signal})`);
  const rep: { servers: { name: string; enabled: boolean; state: string; tools: string[]; error?: string }[]; errors: string[]; note?: string } = JSON.parse(res.stdout);
  const details = [...rep.servers.map((s) => !s.enabled ? `${s.name} 已禁用` : s.error ? `${s.name} ${s.state} · ${s.error.split("\n", 1)[0]}` : `${s.name} ${s.state} (${s.tools.length} 个工具)`), ...rep.errors, ...(rep.note ? [rep.note] : [])];
  if (res.status !== 0 || rep.errors.length || rep.servers.some((s) => s.enabled && s.state !== "connected")) return { status: "fail", detail: details.join("，") || "MCP 检查失败" };
  return rep.servers.some((s) => s.enabled) ? { status: "ok", detail: details.join("，") } : { status: "skip", detail: ["没有启用的 MCP 服务", ...details].join("，") };
}

export async function runDoctor(cliPath: string, cwd: string, agentDir: string): Promise<number> {
  let code = 0;
  for (const [name, fn] of [
    ["Node.js", () => ({ status: Number(process.versions.node.split(".")[0]) >= 24 ? "ok" : "fail", detail: `${process.version}（项目要求 ≥24）` })],
    ["SQLite", checkFts], ["配置", () => checkConfig(cwd, agentDir)], ["系统提示词", () => checkSystemPrompt(cliPath, agentDir)],
    ["Pi RPC", async () => ({ status: "ok", detail: await checkRpc(cliPath) })], ["MCP", () => checkMcp(cliPath, cwd, agentDir)],
  ] as [string, () => Check | Promise<Check>][]) {
    let out: Check; try { out = await fn(); } catch (e) { out = { status: "fail", detail: e instanceof Error ? e.message : String(e) }; }
    console.log(`[${out.status.toUpperCase()}] ${name}  ${out.detail}`);
    if (out.status === "fail") code = 1;
  }
  return code;
}

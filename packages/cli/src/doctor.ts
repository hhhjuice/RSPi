import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  RpcClient,
  SettingsManager,
  type JsonAgentSessionEvent,
  type RpcExtensionUIRequest,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@rspi/core";
import { getProjectPaths } from "@rspi/core/paths";

interface Check {
  status: "ok" | "skip" | "fail";
  detail: string;
}

function isProjectTrusted(cwd: string, agentDir: string): boolean {
  try {
    const rootPath = realpathSync(cwd);
    const hasConfig =
      hasTrustRequiringProjectResources(rootPath) || existsSync(getProjectPaths(rootPath).configPath);
    const stored = new ProjectTrustStore(agentDir).get(rootPath);
    if (stored !== null) return stored;
    const policy = SettingsManager.create(rootPath, agentDir, { projectTrusted: false }).getDefaultProjectTrust();
    return policy === "always" || (policy === "ask" && !hasConfig);
  } catch {
    return false;
  }
}

export function checkConfig(cwd: string, agentDir: string): Check {
  const trusted = isProjectTrusted(cwd, agentDir);
  const { errors } = loadConfig({ workspace: cwd, agentDir, trusted });
  if (errors.length) {
    return { status: "fail", detail: errors.join("；") };
  }
  return { status: "ok", detail: "配置文件校验通过" };
}

export async function checkSystemPrompt(cliPath: string, agentDir: string): Promise<Check> {
  const legacyPath = join(agentDir, "APPEND_SYSTEM.md");
  let legacyEntry: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    legacyEntry = await lstat(legacyPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  if (legacyEntry) {
    let validFile = legacyEntry.isFile();
    if (!validFile && legacyEntry.isSymbolicLink()) {
      try {
        validFile = (await stat(legacyPath)).isFile();
      } catch {
        validFile = false;
      }
    }
    if (validFile) {
      return {
        status: "skip",
        detail: `检测到遗留 ${legacyPath}，Pi 仍会将其追加到系统提示词；建议将自定义内容合并到设置页「系统提示词」后删除该文件`,
      };
    }
    return {
      status: "skip",
      detail: `检测到异常遗留条目 ${legacyPath}（目录、非普通文件或失效符号链接），请手动清理该条目`,
    };
  }

  const customPath = join(agentDir, "SYSTEM.md");
  try {
    const customStat = await stat(customPath);
    if (customStat.isFile()) {
      const content = (await readFile(customPath, "utf8")).trim();
      if (content) {
        return { status: "ok", detail: `已启用自定义系统提示词（${customPath}）` };
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }

  let resolvedCli = cliPath;
  try {
    resolvedCli = realpathSync(cliPath);
  } catch {
    // 入口路径尚未落盘或无法解析时回退原路径
  }
  const builtinPath = join(dirname(resolvedCli), "SYSTEM.md");
  try {
    const builtinStat = await stat(builtinPath);
    if (!builtinStat.isFile()) {
      return { status: "fail", detail: `内置系统提示词不是有效文件：${builtinPath}` };
    }
    const content = (await readFile(builtinPath, "utf8")).trim();
    if (!content) {
      return { status: "fail", detail: `内置系统提示词为空：${builtinPath}` };
    }
    return { status: "ok", detail: "使用内置系统提示词" };
  } catch (error) {
    return {
      status: "fail",
      detail: `无法读取内置系统提示词 ${builtinPath}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkFts(): Promise<Check> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(content)");
    db.prepare("INSERT INTO probe VALUES (?)").run("remote sensing");
    const found = db.prepare("SELECT rowid FROM probe WHERE probe MATCH ?").get("sensing");
    if (!found) throw new Error("FTS5 检索未返回已写入的记录");
    return { status: "ok", detail: "FTS5 建表、写入及 MATCH 查询通过" };
  } catch (error) {
    if (error instanceof Error && error.message === "no such module: fts5") {
      return { status: "skip", detail: "缺少 FTS5，新建账本使用 LIKE 检索" };
    }
    throw error;
  } finally {
    db.close();
  }
}

/** 临时会话只执行诊断扩展命令，无需模型或凭据。 */
async function checkRpc(cliPath: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rspi-rpc-"));
  const extension = join(import.meta.dirname, "doctor-probe.js");
  const client = new RpcClient({
    cliPath: resolve(cliPath),
    cwd: dir,
    env: {
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    },
    args: ["--offline", "--no-session", "--no-extensions", "--no-skills", "-e", extension],
  });
  try {
    let entryId: string | undefined;
    let notified = false;
    // Pi 1.6.1 的 onEvent 也会交付扩展 UI 消息，其公开监听器类型只列出会话事件。
    client.onEvent((event: JsonAgentSessionEvent | RpcExtensionUIRequest) => {
      if (event.type === "entry_appended" && event.entry.type === "custom" &&
          event.entry.customType === "rspi-task") {
        entryId = event.entry.id;
      }
      if (event.type === "extension_ui_request" && event.method === "notify" &&
          event.message === "rspi-doctor-probe" && typeof event.id === "string") {
        notified = true;
      }
    });
    await client.start();
    const { sessionId } = await client.getState();
    // 即使扩展加载失败，也避免将诊断文本发给模型。
    if (!(await client.getCommands()).some(command => command.name === "rspi-doctor-probe")) {
      throw new Error("RPC 诊断命令未加载");
    }
    await client.prompt("/rspi-doctor-probe");
    const { entries } = await client.getEntries();
    if (!sessionId || !entryId || !entries.some(entry => entry.id === entryId && entry.type === "custom" &&
        entry.customType === "rspi-task" && (entry.data as { taskId?: string } | undefined)?.taskId === "doctor")) {
      throw new Error("RPC 自定义条目与回放记录不一致");
    }
    if (!notified) throw new Error("RPC 未收到扩展 UI 通知");
    return "get_state、entry_appended (rspi-task)、get_entries 回放及 extension_ui_request (notify) 通过";
  } finally {
    try {
      await client.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

interface McpList {
  servers: { name: string; enabled: boolean; state: string; tools: string[]; error?: string }[];
  errors: string[];
  note?: string;
}

/** 让 Pi 负责项目受信任判断、凭据加载及传输协议协商。 */
export function checkMcp(cliPath: string, cwd: string, agentDir: string): Check {
  const result = spawnSync(process.execPath, [resolve(cliPath), "mcp", "list", "--json"], {
    cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!result.stdout.trim()) throw new Error(`Pi MCP 检查未返回结果 (exit ${result.status ?? result.signal})`);
  const report: McpList = JSON.parse(result.stdout);
  const details = report.servers.map(server => {
    if (!server.enabled) return `${server.name} 已禁用`;
    if (server.error) return `${server.name} ${server.state} · ${server.error.split("\n", 1)[0]}`;
    return `${server.name} ${server.state} (${server.tools.length} 个工具)`;
  });
  if (report.errors.length) details.push(...report.errors);
  if (report.note) details.push(report.note);
  if (result.status !== 0 || report.errors.length || report.servers.some(s => s.enabled && s.state !== "connected")) {
    return { status: "fail", detail: details.join("，") || "MCP 检查失败" };
  }
  if (!report.servers.some(server => server.enabled)) {
    return { status: "skip", detail: ["没有启用的 MCP 服务", ...details].join("，") };
  }
  return { status: "ok", detail: details.join("，") };
}

export async function runDoctor(cliPath: string, cwd: string, agentDir: string): Promise<number> {
  const supported = Number(process.versions.node.split(".")[0]) >= 24;
  const checks: [string, () => Check | Promise<Check>][] = [
    ["Node.js", () => ({ status: supported ? "ok" : "fail", detail: `${process.version}（项目要求 ≥24）` })],
    ["SQLite", checkFts],
    ["配置", () => checkConfig(cwd, agentDir)],
    ["系统提示词", () => checkSystemPrompt(cliPath, agentDir)],
    ["Pi RPC", async () => ({ status: "ok", detail: await checkRpc(cliPath) })],
    ["MCP", () => checkMcp(cliPath, cwd, agentDir)],
  ];
  let exitCode = 0;
  for (const [name, check] of checks) {
    let outcome: Check;
    try {
      outcome = await check();
    } catch (error) {
      outcome = { status: "fail", detail: error instanceof Error ? error.message : String(error) };
    }
    console.log(`[${outcome.status.toUpperCase()}] ${name}  ${outcome.detail}`);
    if (outcome.status === "fail") exitCode = 1;
  }
  return exitCode;
}

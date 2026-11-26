import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { RpcClient, type JsonAgentSessionEvent, type RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";

interface Check {
  status: "ok" | "skip" | "fail";
  detail: string;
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

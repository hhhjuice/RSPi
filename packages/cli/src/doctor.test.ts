import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { checkMcp } from "./doctor.js";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));
beforeAll(() => {
  execFileSync("pnpm", ["--filter", "@rspi/cli...", "run", "build"], { cwd: root });
}, 30_000);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rspi-doctor-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("构建产物可初始化、检查 SQLite 并通过 RPC 收发真实条目", () => {
  const options = { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent") }, encoding: "utf8" as const };
  execFileSync(process.execPath, [cli, "init"], options);
  const output = execFileSync(process.execPath, [cli, "doctor"], options);
  expect(output).toMatch(/\[(OK|SKIP)\] SQLite/);
  expect(output).toContain("[OK] Pi RPC");
  expect(output).toContain("entry_appended (rspi-task)");
  expect(output).toContain("extension_ui_request (notify)");
  expect(output).toContain("[SKIP] MCP");
}, 30_000);

test("SQLite 不可用时报告失败并继续运行其余自检", () => {
  const result = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --no-experimental-sqlite`,
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("[OK] Node.js");
  expect(result.stdout).toMatch(/\[FAIL\] SQLite.*node:sqlite/);
  expect(result.stdout).toContain("[OK] Pi RPC");
  expect(result.stdout).toContain("[SKIP] MCP");
}, 30_000);

test("通过 Pi 完成初始化握手并发现工具，协议不兼容时报告失败", () => {
  const server = join(dir, "server.mjs");
  const received = join(dir, "client-version");
  const version = join(dir, "server-version");
  writeFileSync(server, `
    import { createInterface } from 'node:readline';
    import { readFileSync, writeFileSync } from 'node:fs';
    const [received, version] = process.argv.slice(2);
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      let result;
      if (msg.method === 'initialize') {
        writeFileSync(received, msg.params.protocolVersion);
        result = { protocolVersion: readFileSync(version, 'utf8'), capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' } };
      } else if (msg.method === 'tools/list') {
        result = { tools: [{ name: 'inspect', inputSchema: { type: 'object' } }] };
      } else { result = {}; }
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    }
  `);
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: [server, received, version] } },
  }));
  writeFileSync(version, "2025-11-25");
  expect(checkMcp(cli, dir, dir)).toMatchObject({ status: "ok", detail: expect.stringContaining("1 个工具") });
  expect(readFileSync(received, "utf8")).toBe("2025-11-25");
  writeFileSync(version, "2099-01-01");
  expect(checkMcp(cli, dir, dir)).toMatchObject({ status: "fail", detail: expect.stringContaining("unsupported protocol version 2099-01-01") });
}, 30_000);

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkConfig, checkMcp, checkSystemPrompt } from "./doctor.js";
import { LEGACY_APPEND_SYSTEM_PROMPT } from "./init.js";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
let dir: string;
const runDoctorCli = (cwd: string, agentDir: string, extraEnv: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [cli, "doctor"], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...extraEnv }, encoding: "utf8", timeout: 20_000 });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rspi-doctor-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("构建产物可初始化、校验配置/提示词/SQLite/RPC，并在 SQLite 禁用时继续其余自检", () => {
  const agentDir = join(dir, "agent");
  execFileSync(process.execPath, [cli, "init"], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8" });
  const ok = runDoctorCli(dir, agentDir);
  expect(ok.status).toBe(0);
  for (const s of ["[OK] 配置", "[OK] 系统提示词", "[OK] Pi RPC", "entry_appended (rspi-task)", "extension_ui_request (notify)", "[SKIP] MCP"])
    expect(ok.stdout).toContain(s);
  expect(ok.stdout).toMatch(/\[(OK|SKIP)\] SQLite/);

  const noSqlite = runDoctorCli(dir, join(dir, "a2"), { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --no-experimental-sqlite` });
  expect(noSqlite.status).toBe(1);
  expect(noSqlite.stdout).toMatch(/\[FAIL\] SQLite.*node:sqlite/);
  for (const s of ["[OK] Node.js", "[OK] 配置", "[OK] 系统提示词", "[OK] Pi RPC", "[SKIP] MCP"]) expect(noSqlite.stdout).toContain(s);
}, 30_000);

test("doctor 检出全局与受信任项目的遗留非法配置，未信任项目不误报", () => {
  const agentDir = join(dir, "agent"), proj = join(dir, "project");
  mkdirSync(agentDir, { recursive: true }); mkdirSync(join(proj, ".pi"), { recursive: true });
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ language: "zh-CN", transfer: { servers: {} }, permissions: { uploadConfirmBytes: 1024 } }));
  const badGlobal = runDoctorCli(dir, agentDir);
  expect(badGlobal.status).toBe(1); expect(badGlobal.stdout).toMatch(/\[FAIL\] 配置.*rspi\.json/);

  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ language: "zh-CN", web: { dataRoots: [] } }));
  expect(runDoctorCli(dir, agentDir).status).toBe(0);

  writeFileSync(join(proj, ".pi", "rspi.json"), JSON.stringify({ language: "zh-CN", transfer: { servers: {} } }));
  expect(checkConfig(proj, agentDir)).toMatchObject({ status: "ok" });
  expect(runDoctorCli(proj, agentDir).status).toBe(0);

  new ProjectTrustStore(agentDir).set(proj, true);
  expect(checkConfig(proj, agentDir)).toMatchObject({ status: "fail", detail: expect.stringContaining("rspi.json") });
  expect(runDoctorCli(proj, agentDir).status).toBe(1);

  writeFileSync(join(proj, ".pi", "rspi.json"), JSON.stringify({ language: "zh-CN" }));
  expect(runDoctorCli(proj, agentDir).status).toBe(0);
}, 30_000);

test("启动自动迁移未修改 APPEND_SYSTEM.md，校验自定义/符号链接/内置 SYSTEM.md 与异常遗留条目", async () => {
  const agentDir = join(dir, "agent"), dots = join(dir, "dots");
  mkdirSync(agentDir, { recursive: true }); mkdirSync(dots, { recursive: true });
  const legacy = join(agentDir, "APPEND_SYSTEM.md"), custom = join(agentDir, "SYSTEM.md");

  writeFileSync(legacy, LEGACY_APPEND_SYSTEM_PROMPT);
  expect(runDoctorCli(dir, agentDir)).toMatchObject({ status: 0, stdout: expect.stringContaining("[OK] 系统提示词") });
  expect(existsSync(legacy)).toBe(false);

  writeFileSync(legacy, "My custom legacy\n");
  expect(runDoctorCli(dir, agentDir)).toMatchObject({ status: 0, stdout: expect.stringMatching(/\[SKIP\] 系统提示词.*APPEND_SYSTEM\.md/) });
  expect(readFileSync(legacy, "utf8")).toBe("My custom legacy\n");
  rmSync(legacy);

  const linkedPrompt = join(dots, "SYSTEM.md"); writeFileSync(linkedPrompt, "Custom dotfiles\n"); symlinkSync(linkedPrompt, custom);
  expect(await checkSystemPrompt(cli, agentDir)).toMatchObject({ status: "ok", detail: expect.stringContaining("已启用自定义系统提示词") });
  rmSync(custom); writeFileSync(custom, "  \n\t ");
  expect(await checkSystemPrompt(cli, agentDir)).toEqual({ status: "ok", detail: "使用内置系统提示词" });
  rmSync(custom);

  const fakeDist = join(dir, "fake-dist"), fakeBin = join(dir, "fake-bin"), linkedCli = join(fakeBin, "rspi");
  mkdirSync(fakeDist, { recursive: true }); mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeDist, "bin.js"), "#!/usr/bin/env node\n"); symlinkSync(join(fakeDist, "bin.js"), linkedCli);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({ status: "fail", detail: expect.stringContaining("SYSTEM.md") });
  writeFileSync(join(fakeDist, "SYSTEM.md"), "  \n");
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({ status: "fail", detail: expect.stringContaining("为空") });
  writeFileSync(join(fakeDist, "SYSTEM.md"), "Builtin\n");
  expect(await checkSystemPrompt(linkedCli, agentDir)).toEqual({ status: "ok", detail: "使用内置系统提示词" });

  const extLeg = join(dots, "legacy.md"); writeFileSync(extLeg, "Legacy\n"); symlinkSync(extLeg, legacy);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({ status: "skip", detail: expect.stringContaining("合并到设置页") });
  rmSync(legacy); symlinkSync(join(dots, "missing.md"), legacy);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({ status: "skip", detail: expect.stringContaining("手动清理") });
  rmSync(legacy); mkdirSync(legacy);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({ status: "skip", detail: expect.stringContaining("手动清理") });
}, 30_000);

test("通过 Pi 完成 MCP 握手并发现工具，协议不兼容时报错", () => {
  const server = join(dir, "server.mjs"), received = join(dir, "client-version"), version = join(dir, "server-version");
  writeFileSync(server, `import{createInterface}from'node:readline';import{readFileSync,writeFileSync}from'node:fs';const[r,v]=process.argv.slice(2);for await(const l of createInterface({input:process.stdin})){const m=JSON.parse(l);if(m.id===undefined)continue;const result=m.method==='initialize'?(writeFileSync(r,m.params.protocolVersion),{protocolVersion:readFileSync(v,'utf8'),capabilities:{tools:{}},serverInfo:{name:'f',version:'1'}}):m.method==='tools/list'?{tools:[{name:'inspect',inputSchema:{type:'object'}}]}:{};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}`);
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [server, received, version] } } }));
  writeFileSync(version, "2025-11-25");
  expect(checkMcp(cli, dir, dir)).toMatchObject({ status: "ok", detail: expect.stringContaining("1 个工具") });
  expect(readFileSync(received, "utf8")).toBe("2025-11-25");
  writeFileSync(version, "2099-01-01");
  expect(checkMcp(cli, dir, dir)).toMatchObject({ status: "fail", detail: expect.stringContaining("unsupported protocol version 2099-01-01") });
}, 30_000);

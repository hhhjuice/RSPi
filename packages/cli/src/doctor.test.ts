import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test } from "vitest";
import { checkConfig, checkMcp, checkSystemPrompt } from "./doctor.js";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const LEGACY_TEMPLATE = `You are a remote sensing analyst working inside RSPi. Inspect source imagery before proposing a plan. Use English remote sensing terms for tool_search. Refer to project assets by their registered IDs and use staged handles from the ledger for remote calls.

State the coordinate frame, CRS, bands and measurement units. Use quantitative sources for measurements and display_only views for visual checks. Verify results against the original imagery and overlays where available.

Separate observed, inferred, insufficient_evidence, not_observed and execution_failed findings. Cite evidence asset IDs, methods and limitations. Reply in the configured language.`;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rspi-doctor-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("构建产物可初始化、校验配置与系统提示词、检查 SQLite 并通过 RPC 收发真实条目", () => {
  const agentDir = join(dir, "agent");
  const options = { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8" as const };
  execFileSync(process.execPath, [cli, "init"], options);
  const output = execFileSync(process.execPath, [cli, "doctor"], options);
  expect(output).toMatch(/\[(OK|SKIP)\] SQLite/);
  expect(output).toContain("[OK] 配置");
  expect(output).toContain("[OK] 系统提示词");
  expect(output).toContain("[OK] Pi RPC");
  expect(output).toContain("entry_appended (rspi-task)");
  expect(output).toContain("extension_ui_request (notify)");
  expect(output).toContain("[SKIP] MCP");
}, 30_000);

test("doctor 检出遗留非法配置字段并在清理后恢复通过", () => {
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "rspi.json"),
    JSON.stringify({
      language: "zh-CN",
      transfer: { servers: {} },
      permissions: { uploadConfirmBytes: 1024 },
    }),
  );
  const failed = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(failed.error).toBeUndefined();
  expect(failed.status).toBe(1);
  expect(failed.stdout).toMatch(/\[FAIL\] 配置.*rspi\.json/);

  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ language: "zh-CN", web: { dataRoots: [] } }));
  const passed = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(passed.error).toBeUndefined();
  expect(passed.status).toBe(0);
  expect(passed.stdout).toContain("[OK] 配置");
}, 30_000);

test("启动时自动删除未修改的遗留 APPEND_SYSTEM.md，用户修改版保留并在 doctor 中提示", () => {
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  const legacyPath = join(agentDir, "APPEND_SYSTEM.md");

  writeFileSync(legacyPath, LEGACY_TEMPLATE);
  const cleaned = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(cleaned.error).toBeUndefined();
  expect(cleaned.status).toBe(0);
  expect(existsSync(legacyPath)).toBe(false);
  expect(cleaned.stdout).toContain("[OK] 系统提示词");

  writeFileSync(legacyPath, "My custom legacy prompt\n");
  const noticed = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(noticed.error).toBeUndefined();
  expect(noticed.status).toBe(0);
  expect(existsSync(legacyPath)).toBe(true);
  expect(readFileSync(legacyPath, "utf8")).toBe("My custom legacy prompt\n");
  expect(noticed.stdout).toMatch(/\[SKIP\] 系统提示词.*APPEND_SYSTEM\.md/);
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
  expect(result.stdout).toContain("[OK] 配置");
  expect(result.stdout).toContain("[OK] 系统提示词");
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

test("受信任项目 .pi/rspi.json 含遗留 transfer 字段时 doctor 报 FAIL，未信任项目不误报", () => {
  const agentDir = join(dir, "agent");
  const projectDir = join(dir, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  writeFileSync(
    join(projectDir, ".pi", "rspi.json"),
    JSON.stringify({ language: "zh-CN", transfer: { servers: {} } }),
  );

  // 未信任项目不加载 .pi/rspi.json，不误报
  const untrusted = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: projectDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(untrusted.error).toBeUndefined();
  expect(untrusted.status).toBe(0);
  expect(untrusted.stdout).toContain("[OK] 配置");
  expect(checkConfig(projectDir, agentDir)).toMatchObject({ status: "ok" });

  // 显式信任项目后，doctor 检出 .pi/rspi.json 中的遗留 transfer 字段
  new ProjectTrustStore(agentDir).set(projectDir, true);
  const trustedFail = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: projectDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(trustedFail.error).toBeUndefined();
  expect(trustedFail.status).toBe(1);
  expect(trustedFail.stdout).toMatch(/\[FAIL\] 配置.*rspi\.json/);
  expect(checkConfig(projectDir, agentDir)).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("rspi.json"),
  });

  // 清理遗留字段后恢复通过
  writeFileSync(join(projectDir, ".pi", "rspi.json"), JSON.stringify({ language: "zh-CN" }));
  const trustedPass = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: projectDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(trustedPass.error).toBeUndefined();
  expect(trustedPass.status).toBe(0);
  expect(trustedPass.stdout).toContain("[OK] 配置");
}, 30_000);

test("系统提示词检查支持自定义 SYSTEM.md 符号链接、忽略空自定义文件，并校验内置提示词与异常遗留条目", async () => {
  const agentDir = join(dir, "agent");
  const dotfilesDir = join(dir, "dotfiles");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(dotfilesDir, { recursive: true });

  // 自定义 SYSTEM.md 为指向非空文件的符号链接 -> 识别为已启用自定义
  const linkedPrompt = join(dotfilesDir, "SYSTEM.md");
  writeFileSync(linkedPrompt, "Custom dotfiles prompt\n");
  const customPath = join(agentDir, "SYSTEM.md");
  symlinkSync(linkedPrompt, customPath);
  const customSymlink = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(customSymlink.error).toBeUndefined();
  expect(customSymlink.status).toBe(0);
  expect(customSymlink.stdout).toMatch(/\[OK\] 系统提示词.*已启用自定义系统提示词/);

  // 自定义 SYSTEM.md 为空/仅空白 -> 不误报已启用自定义，回退检查内置提示词
  rmSync(customPath);
  writeFileSync(customPath, "   \n\t  ");
  const emptyCustom = spawnSync(process.execPath, [cli, "doctor"], {
    cwd: dir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(emptyCustom.error).toBeUndefined();
  expect(emptyCustom.status).toBe(0);
  expect(emptyCustom.stdout).toContain("[OK] 系统提示词  使用内置系统提示词");
  expect(emptyCustom.stdout).not.toContain("已启用自定义系统提示词");
  rmSync(customPath);

  // 内置 SYSTEM.md 通过符号链接入口定位，缺失或为空时返回 fail
  const fakeDist = join(dir, "fake-dist");
  const fakeBinDir = join(dir, "fake-bin");
  mkdirSync(fakeDist, { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });
  writeFileSync(join(fakeDist, "bin.js"), "#!/usr/bin/env node\n");
  const linkedCli = join(fakeBinDir, "rspi");
  symlinkSync(join(fakeDist, "bin.js"), linkedCli);

  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("SYSTEM.md"),
  });
  writeFileSync(join(fakeDist, "SYSTEM.md"), "   \n");
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("为空"),
  });
  writeFileSync(join(fakeDist, "SYSTEM.md"), "Builtin prompt\n");
  expect(await checkSystemPrompt(linkedCli, agentDir)).toEqual({
    status: "ok",
    detail: "使用内置系统提示词",
  });

  // 遗留 APPEND_SYSTEM.md 区分有效符号链接与目录/失效链接
  const legacyPath = join(agentDir, "APPEND_SYSTEM.md");
  const externalLegacy = join(dotfilesDir, "legacy.md");
  writeFileSync(externalLegacy, "Legacy custom prompt\n");
  symlinkSync(externalLegacy, legacyPath);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({
    status: "skip",
    detail: expect.stringContaining("合并到设置页"),
  });
  rmSync(legacyPath);

  symlinkSync(join(dotfilesDir, "missing.md"), legacyPath);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({
    status: "skip",
    detail: expect.stringContaining("手动清理"),
  });
  rmSync(legacyPath);

  mkdirSync(legacyPath);
  expect(await checkSystemPrompt(linkedCli, agentDir)).toMatchObject({
    status: "skip",
    detail: expect.stringContaining("手动清理"),
  });
}, 30_000);

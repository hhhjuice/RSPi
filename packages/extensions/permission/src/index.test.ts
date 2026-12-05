import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bashAllowed, defaultConfig, permissionFor, planningAllowsTool } from "@rspi/core";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import permission from "./index.js";

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "rspi-approval-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

it("只有单个白名单命令及工作区内的参数可以免审批", () => {
  writeFileSync(join(cwd, "a b.txt"), "hello");
  expect(bashAllowed(cwd, 'cat "a b.txt"', ["cat"])).toBe(true);
  for (const char of [";", "&", "|", "`", "$", "(", ")", "<", ">", "\n"]) {
    expect(bashAllowed(cwd, "cat a" + char + "b", ["cat"])).toBe(false);
  }
  symlinkSync(tmpdir(), join(cwd, "outside"));
  for (const command of [
    "cat outside/test",
    "cat ../test",
    "cat --file=/etc/passwd",
    "cat ~",
    "cat 'unterminated",
  ]) {
    expect(bashAllowed(cwd, command, ["cat"])).toBe(false);
  }
});

it("精确规则优先于通配规则，路径条件解析符号链接及未来文件", () => {
  const config = defaultConfig();
  config.permissions.rules = [
    { tool: "*", action: "deny" },
    { tool: "write", action: "allow", paths: ["./**"] },
  ];
  expect(permissionFor(cwd, "write", { path: "nested/later" }, config)).toBe("allow");
  expect(permissionFor(cwd, "write", { path: "../elsewhere" }, config)).toBe("deny");
  config.permissions.rules = [];
  expect(permissionFor(cwd, "write", { path: "@~/later" }, config)).toBe("ask");
  expect(permissionFor(cwd, "write", { path: new URL("file:///etc/later").href }, config)).toBe("ask");
  expect(permissionFor(cwd, "mcp__s__delete", {}, config, { destructiveHint: true })).toBe("ask");
  expect(permissionFor(cwd, "mcp__s__get", {}, config, { readOnlyHint: true })).toBe("allow");
});

it("真实权限钩子在 RPC 请求确认，yolo 仅对当前父会话生效", async () => {
  const h = extensionHarness(permission, cwd);
  const event = { toolName: "bash", input: { command: "date" } };
  h.ui.confirm.mockResolvedValue(false);
  expect(await h.emit("tool_call", event)).toMatchObject({ block: true });
  expect(h.ui.confirm).toHaveBeenCalledWith("RSPi 权限审批", expect.stringContaining("date"), {
    blockedKind: "permission",
  });
  await h.command("yolo");
  expect(await h.emit("tool_call", event)).toBeUndefined();
  vi.stubEnv("RSPI_SUBAGENT", "1");
  vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
  expect(await h.emit("tool_call", event)).toMatchObject({ block: true });
  expect(await h.emit("tool_call", { toolName: "write", input: { path: "outside.txt" } })).toMatchObject({
    block: true,
  });
  expect(
    await h.emit("tool_call", { toolName: "write", input: { path: "outputs/t1/steps/s1/x" } }),
  ).toBeUndefined();
  expect(
    await h.emit("tool_call", { toolName: "edit", input: { path: "outputs/t1/steps/s2/x" } }),
  ).toMatchObject({ block: true });
  expect(h.ui.confirm).toHaveBeenCalledTimes(1);
});

it("yolo 权限模式支持显式参数、写入会话条目并在 session_start 恢复", async () => {
  const h = extensionHarness(permission, cwd);
  const event = { toolName: "bash", input: { command: "date" } };
  h.ui.confirm.mockResolvedValue(false);

  // 显式开启 yolo，写入 rspi-permission 条目
  await h.command("yolo", "yolo");
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-permission", data: { mode: "yolo" } });
  expect(await h.emit("tool_call", event)).toBeUndefined();

  // 重新触发 session_start 应保持上次持久化的 yolo 模式
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", event)).toBeUndefined();

  // 显式切回 default 后恢复审批拦截
  await h.command("yolo", "default");
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-permission", data: { mode: "default" } });
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", event)).toMatchObject({ block: true });

  // 子智能体启动始终忽略持久化的 yolo 状态
  await h.command("yolo", "on");
  vi.stubEnv("RSPI_SUBAGENT", "1");
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", event)).toMatchObject({ block: true });
});

it("enforces mcp__* annotation priority, rules override, subagent constraints, planningAllowsTool, and bashAllowed metacharacters", () => {
  const config = defaultConfig();
  // MCP 注解优先级：先检 destructiveHint 再检 readOnlyHint；无注解与非破坏性 readOnlyHint: false 默认放行
  expect(permissionFor(cwd, "mcp__s__del", {}, config, { destructiveHint: true })).toBe("ask");
  expect(permissionFor(cwd, "mcp__s__both", {}, config, { readOnlyHint: true, destructiveHint: true })).toBe("ask");
  expect(permissionFor(cwd, "mcp__s__read", {}, config, { readOnlyHint: true })).toBe("allow");
  expect(permissionFor(cwd, "mcp__s__plain", {}, config)).toBe("allow");
  expect(permissionFor(cwd, "mcp__s__write", {}, config, { readOnlyHint: false })).toBe("allow");

  // 显式 permissions.rules 覆盖默认 MCP 策略
  config.permissions.rules = [
    { tool: "mcp__s__write", action: "deny" },
    { tool: "mcp__*", action: "ask" },
  ];
  expect(permissionFor(cwd, "mcp__s__write", {}, config, { readOnlyHint: false })).toBe("deny");
  expect(permissionFor(cwd, "mcp__s__plain", {}, config)).toBe("ask");
  expect(permissionFor(cwd, "mcp__s__read", {}, config, { readOnlyHint: true })).toBe("ask");
  config.permissions.rules = [];

  // 工作区外 edit 返回 ask
  expect(permissionFor(cwd, "edit", { path: "../outside.txt" }, config)).toBe("ask");

  // RSPI_SUBAGENT=1 下拒绝 powershell、缺失/越界 RSPI_STEP_DIR 的 write/edit，放行白名单 bash
  config.permissions.bashAllowlist = ["cat"];
  writeFileSync(join(cwd, "ok.txt"), "ok");
  vi.stubEnv("RSPI_SUBAGENT", "1");
  expect(permissionFor(cwd, "powershell", { command: "Get-Date" }, config)).toBe("deny");
  expect(permissionFor(cwd, "bash", { command: "cat ok.txt" }, config)).toBe("allow");
  expect(permissionFor(cwd, "write", { path: "outputs/t1/steps/s1/a.txt" }, config)).toBe("deny");
  vi.stubEnv("RSPI_STEP_DIR", "../escape");
  expect(permissionFor(cwd, "edit", { path: "outputs/t1/steps/s1/a.txt" }, config)).toBe("deny");
  vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
  expect(permissionFor(cwd, "edit", { path: "outputs/t1/steps/s1/a.txt" }, config)).toBe("allow");
  vi.unstubAllEnvs();

  // planningAllowsTool：mcpResourceTools 校验、白名单 bash 与 codemode
  expect(planningAllowsTool(cwd, "read_mcp_resource", {}, config, { readOnlyHint: true })).toBe(true);
  expect(planningAllowsTool(cwd, "read_mcp_resource", {}, config, { readOnlyHint: true, destructiveHint: true })).toBe(false);
  expect(planningAllowsTool(cwd, "list_mcp_resources", {}, config)).toBe(false);
  expect(planningAllowsTool(cwd, "bash", { command: "cat ok.txt" }, config)).toBe(true);
  expect(planningAllowsTool(cwd, "bash", { command: "rm ok.txt" }, config)).toBe(false);
  expect(planningAllowsTool(cwd, "codemode", {}, config)).toBe(true);

  // bashAllowed 元字符与标志边界
  for (const bad of [
    "",
    "   ",
    "cat a\rb",
    "cat *.tif",
    "cat ?.tif",
    "cat [a].tif",
    "cat {a,b}.tif",
    "cat !hist",
    "cat #comment",
    "cat ~user/file",
    "cat ok.txt\\",
    "cat -I/etc/passwd ok.txt",
    "cat --file=",
  ]) {
    expect(bashAllowed(cwd, bad, ["cat"]), `should reject ${JSON.stringify(bad)}`).toBe(false);
  }
});

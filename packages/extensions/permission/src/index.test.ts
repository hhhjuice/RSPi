import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bashAllowed, defaultConfig, permissionFor } from "@rspi/core";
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

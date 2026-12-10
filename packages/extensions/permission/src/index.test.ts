import { symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bashAllowed, defaultConfig, permissionFor, planningAllowsTool } from "@rspi/core";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import permission from "./index.js";

const tmp = makeTempDirs();
let cwd: string;
beforeEach(() => { cwd = tmp.create("rspi-approval-"); });
afterEach(() => { vi.unstubAllEnvs(); tmp.clean(); });

it("enforces bashAllowlist metacharacters, path confinement, rule priority, MCP annotations, subagent & planning guards", () => {
  writeFileSync(join(cwd, "a b.txt"), "hi"); writeFileSync(join(cwd, "ok.txt"), "ok"); symlinkSync(tmpdir(), join(cwd, "outside"));
  expect(bashAllowed(cwd, 'cat "a b.txt"', ["cat"])).toBe(true);
  for (const bad of [";", "&", "|", "`", "$", "(", ")", "<", ">", "\n"].map((c) => "cat a" + c + "b").concat([
    "cat outside/t", "cat ../t", "cat --file=/etc/passwd", "cat ~", "cat 'unterm", "", "   ",
    "cat a\rb", "cat *.tif", "cat ?.tif", "cat [a].tif", "cat {a,b}.tif", "cat !h", "cat #c", "cat ~u/f", "cat ok.txt\\", "cat -I/etc/passwd ok.txt", "cat --file=",
  ])) expect(bashAllowed(cwd, bad, ["cat"]), bad).toBe(false);

  const cfg = defaultConfig();
  cfg.permissions.rules = [{ tool: "*", action: "deny" }, { tool: "write", action: "allow", paths: ["./**"] }];
  expect(permissionFor(cwd, "write", { path: "nested/later" }, cfg)).toBe("allow");
  expect(permissionFor(cwd, "write", { path: "../elsewhere" }, cfg)).toBe("deny");

  cfg.permissions.rules = [];
  for (const [tool, input, hints, want] of [
    ["write", { path: "@~/later" }, undefined, "ask"], ["write", { path: new URL("file:///etc/later").href }, undefined, "ask"],
    ["edit", { path: "../outside.txt" }, undefined, "ask"], ["mcp__s__del", {}, { destructiveHint: true }, "ask"],
    ["mcp__s__both", {}, { readOnlyHint: true, destructiveHint: true }, "ask"], ["mcp__s__read", {}, { readOnlyHint: true }, "allow"],
    ["mcp__s__plain", {}, undefined, "allow"], ["mcp__s__write", {}, { readOnlyHint: false }, "allow"],
  ] as const) expect(permissionFor(cwd, tool, input, cfg, hints)).toBe(want);

  cfg.permissions.rules = [{ tool: "mcp__s__write", action: "deny" }, { tool: "mcp__*", action: "ask" }];
  expect(permissionFor(cwd, "mcp__s__write", {}, cfg, { readOnlyHint: false })).toBe("deny");
  expect(permissionFor(cwd, "mcp__s__read", {}, cfg, { readOnlyHint: true })).toBe("ask");

  cfg.permissions.rules = []; cfg.permissions.bashAllowlist = ["cat"];
  vi.stubEnv("RSPI_SUBAGENT", "1");
  expect(permissionFor(cwd, "powershell", { command: "Get-Date" }, cfg)).toBe("deny");
  expect(permissionFor(cwd, "bash", { command: "cat ok.txt" }, cfg)).toBe("allow");
  expect(permissionFor(cwd, "write", { path: "outputs/t1/steps/s1/a.txt" }, cfg)).toBe("deny");
  vi.stubEnv("RSPI_STEP_DIR", "../escape"); expect(permissionFor(cwd, "edit", { path: "outputs/t1/steps/s1/a.txt" }, cfg)).toBe("deny");
  vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1"); expect(permissionFor(cwd, "edit", { path: "outputs/t1/steps/s1/a.txt" }, cfg)).toBe("allow");
  vi.unstubAllEnvs();

  expect(planningAllowsTool(cwd, "read_mcp_resource", {}, cfg, { readOnlyHint: true })).toBe(true);
  expect(planningAllowsTool(cwd, "read_mcp_resource", {}, cfg, { readOnlyHint: true, destructiveHint: true })).toBe(false);
  expect(planningAllowsTool(cwd, "list_mcp_resources", {}, cfg)).toBe(false);
  expect(planningAllowsTool(cwd, "bash", { command: "cat ok.txt" }, cfg)).toBe(true);
  expect(planningAllowsTool(cwd, "bash", { command: "rm ok.txt" }, cfg)).toBe(false);
  expect(planningAllowsTool(cwd, "codemode", {}, cfg)).toBe(true);
});

it("handles RPC confirmation, persisted /yolo session restore, and ignores yolo in subagent", async () => {
  const h = extensionHarness(permission, cwd), ev = { toolName: "bash", input: { command: "date" } };
  h.ui.confirm.mockResolvedValue(false);
  expect(await h.emit("tool_call", ev)).toMatchObject({ block: true });
  expect(h.ui.confirm).toHaveBeenCalledWith("RSPi 权限审批", expect.stringContaining("date"), { blockedKind: "permission" });

  await h.command("yolo", "yolo");
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-permission", data: { mode: "yolo" } });
  expect(await h.emit("tool_call", ev)).toBeUndefined();
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", ev)).toBeUndefined();

  await h.command("yolo", "default");
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-permission", data: { mode: "default" } });
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", ev)).toMatchObject({ block: true });

  await h.command("yolo", "on");
  vi.stubEnv("RSPI_SUBAGENT", "1"); vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
  await h.emit("session_start", {});
  expect(await h.emit("tool_call", ev)).toMatchObject({ block: true });
  expect(await h.emit("tool_call", { toolName: "write", input: { path: "outside.txt" } })).toMatchObject({ block: true });
  expect(await h.emit("tool_call", { toolName: "write", input: { path: "outputs/t1/steps/s1/x" } })).toBeUndefined();
  expect(await h.emit("tool_call", { toolName: "edit", input: { path: "outputs/t1/steps/s2/x" } })).toMatchObject({ block: true });
});

it("rejects prototype-chain keys in /yolo without enabling yolo or persisting entries", async () => {
  const h = extensionHarness(permission, cwd), ev = { toolName: "bash", input: { command: "date" } };
  h.ui.confirm.mockResolvedValue(false);
  for (const key of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
    await h.command("yolo", key);
    expect(h.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("无效的权限模式参数"), "warning");
    expect(h.entries.filter((e) => e.type === "custom" && e.customType === "rspi-permission")).toHaveLength(0);
    expect(await h.emit("tool_call", ev)).toMatchObject({ block: true });
  }
});

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { makeTempDirs } from "./__fixtures__/extension-harness.js";
import { LEGACY_APPEND_SYSTEM_PROMPT, migrateLegacyPrompt, runInit } from "./init.js";

const tmp = makeTempDirs();
afterEach(() => tmp.clean());

test("runInit scaffolds Pi/RSPi config without copying prompts and preserves existing customizations on re-run", async () => {
  const agentDir = join(tmp.create("rspi-init-"), "agent");
  const templates = fileURLToPath(new URL("../../../resources/", import.meta.url));
  await runInit(agentDir, templates);
  expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).sessionDir).toBe(".pi/sessions");
  expect(JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers).toEqual({});
  expect(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).autoEnableCodemode).toBe(false);
  expect(JSON.parse(readFileSync(join(agentDir, "rspi.json"), "utf8"))).toEqual({ language: "zh-CN", web: { dataRoots: [] } });
  expect(existsSync(join(agentDir, "APPEND_SYSTEM.md"))).toBe(false);
  expect(existsSync(join(agentDir, "SYSTEM.md"))).toBe(false);
  for (const p of ["agents/rs-analyst.md", "skills", "prompts", "memory/user.md", "memory/lessons.md", "rspi.json"])
    expect(statSync(join(agentDir, p))).toBeDefined();
  expect(readFileSync(join(agentDir, "agents/rs-analyst.md"), "utf8")).not.toContain("staged");

  writeFileSync(join(agentDir, "agents/reporter.md"), "");
  writeFileSync(join(agentDir, "agents/rs-analyst.md"), "custom role");
  writeFileSync(join(agentDir, "models.json"), "my settings");
  writeFileSync(join(agentDir, "memory/lessons.md"), "my notes");
  await runInit(agentDir, templates);
  expect(readFileSync(join(agentDir, "agents/reporter.md"), "utf8")).toContain("report_write");
  expect(readFileSync(join(agentDir, "agents/rs-analyst.md"), "utf8")).toBe("custom role");
  expect(readFileSync(join(agentDir, "models.json"), "utf8")).toBe("my settings");
  expect(readFileSync(join(agentDir, "memory/lessons.md"), "utf8")).toBe("my notes");
});

test("migrateLegacyPrompt removes empty or unmodified legacy prompt and skips custom files, symlinks, and dirs", async () => {
  const root = tmp.create("rspi-mig-"), agentDir = join(root, "agent"), legacy = join(agentDir, "APPEND_SYSTEM.md");
  mkdirSync(agentDir, { recursive: true });
  expect(await migrateLegacyPrompt(agentDir)).toBe(false);

  for (const content of ["", "  \r\n\t\n ", "\uFEFF" + LEGACY_APPEND_SYSTEM_PROMPT.replaceAll("\n", "  \r\n") + "\r\n"]) {
    writeFileSync(legacy, content);
    expect(await migrateLegacyPrompt(agentDir)).toBe(true);
    expect(existsSync(legacy)).toBe(false);
  }
  writeFileSync(legacy, "Custom\n");
  expect(await migrateLegacyPrompt(agentDir)).toBe(false);
  expect(readFileSync(legacy, "utf8")).toBe("Custom\n");
  rmSync(legacy);

  const ext = join(root, "ext.md"); writeFileSync(ext, LEGACY_APPEND_SYSTEM_PROMPT); symlinkSync(ext, legacy);
  expect(await migrateLegacyPrompt(agentDir)).toBe(false);
  expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
  rmSync(legacy);

  symlinkSync(join(root, "missing.md"), legacy);
  expect(await migrateLegacyPrompt(agentDir)).toBe(false);
  rmSync(legacy);

  mkdirSync(legacy);
  expect(await migrateLegacyPrompt(agentDir)).toBe(false);
  expect(lstatSync(legacy).isDirectory()).toBe(true);
});

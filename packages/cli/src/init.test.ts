import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { migrateLegacyPrompt, runInit } from "./init.js";

const LEGACY_TEMPLATE = `You are a remote sensing analyst working inside RSPi. Inspect source imagery before proposing a plan. Use English remote sensing terms for tool_search. Refer to project assets by their registered IDs and use staged handles from the ledger for remote calls.

State the coordinate frame, CRS, bands and measurement units. Use quantitative sources for measurements and display_only views for visual checks. Verify results against the original imagery and overlays where available.

Separate observed, inferred, insufficient_evidence, not_observed and execution_failed findings. Cite evidence asset IDs, methods and limitations. Reply in the configured language.`;

test("初始化提供可用的 Pi 配置，不复制提示词文件，重复执行保留配置和记忆", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-init-"));
  const agentDir = join(root, "agent");
  const templates = fileURLToPath(new URL("../../../resources/", import.meta.url));
  try {
    await runInit(agentDir, templates);
    expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).sessionDir).toBe(".pi/sessions");
    expect(JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers).toEqual({});
    expect(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).autoEnableCodemode).toBe(false);
    expect(JSON.parse(readFileSync(join(agentDir, "rspi.json"), "utf8"))).toEqual({
      language: "zh-CN",
      web: { dataRoots: [] },
    });
    expect(existsSync(join(agentDir, "APPEND_SYSTEM.md"))).toBe(false);
    expect(existsSync(join(agentDir, "SYSTEM.md"))).toBe(false);
    for (const path of [
      "agents/rs-analyst.md",
      "skills",
      "prompts",
      "memory/user.md",
      "memory/lessons.md",
      "rspi.json",
    ]) {
      expect(statSync(join(agentDir, path))).toBeDefined();
    }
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
    expect(existsSync(join(agentDir, "APPEND_SYSTEM.md"))).toBe(false);
    expect(existsSync(join(agentDir, "SYSTEM.md"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("migrateLegacyPrompt 删除空文件与未修改的旧模板（含 CRLF），保留自定义内容并跳过符号链接/目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-migrate-prompt-"));
  const agentDir = join(root, "agent");
  const legacyFile = join(agentDir, "APPEND_SYSTEM.md");
  try {
    mkdirSync(agentDir, { recursive: true });

    // 不存在时返回 false
    expect(await migrateLegacyPrompt(agentDir)).toBe(false);

    // 0 字节与纯空白文件 -> 删除
    writeFileSync(legacyFile, "");
    expect(await migrateLegacyPrompt(agentDir)).toBe(true);
    expect(existsSync(legacyFile)).toBe(false);

    writeFileSync(legacyFile, "  \r\n\t\n ");
    expect(await migrateLegacyPrompt(agentDir)).toBe(true);
    expect(existsSync(legacyFile)).toBe(false);

    // 与旧模板完全一致（含 BOM / CRLF / 行尾空白）-> 删除
    const crlfLegacy = "\uFEFF" + LEGACY_TEMPLATE.replaceAll("\n", "  \r\n") + "\r\n";
    writeFileSync(legacyFile, crlfLegacy);
    expect(await migrateLegacyPrompt(agentDir)).toBe(true);
    expect(existsSync(legacyFile)).toBe(false);

    // 用户已修改的内容 -> 原样保留
    const custom = "Custom remote sensing instructions.\n";
    writeFileSync(legacyFile, custom);
    expect(await migrateLegacyPrompt(agentDir)).toBe(false);
    expect(readFileSync(legacyFile, "utf8")).toBe(custom);
    rmSync(legacyFile);

    // 符号链接 -> 不操作（即使目标为空或旧模板，或失效链接）
    const target = join(root, "external.md");
    writeFileSync(target, LEGACY_TEMPLATE);
    symlinkSync(target, legacyFile);
    expect(await migrateLegacyPrompt(agentDir)).toBe(false);
    expect(lstatSync(legacyFile).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(LEGACY_TEMPLATE);
    rmSync(legacyFile);

    symlinkSync(join(root, "missing.md"), legacyFile);
    expect(await migrateLegacyPrompt(agentDir)).toBe(false);
    expect(lstatSync(legacyFile).isSymbolicLink()).toBe(true);
    rmSync(legacyFile);

    // 非普通文件（目录）-> 不操作
    mkdirSync(legacyFile);
    expect(await migrateLegacyPrompt(agentDir)).toBe(false);
    expect(lstatSync(legacyFile).isDirectory()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

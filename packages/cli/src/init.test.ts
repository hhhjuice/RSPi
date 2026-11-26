import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { runInit } from "./init.js";

test("初始化提供可用的 Pi 配置，重复执行保留配置和记忆", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-init-"));
  const agentDir = join(root, "agent");
  const templates = fileURLToPath(new URL("../../../resources/", import.meta.url));
  try {
    await runInit(agentDir, templates);
    expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).sessionDir).toBe(".pi/sessions");
    expect(JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers).toEqual({});
    expect(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).autoEnableCodemode).toBe(false);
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
    writeFileSync(join(agentDir, "agents/reporter.md"), "");
    writeFileSync(join(agentDir, "agents/rs-analyst.md"), "custom role");
    writeFileSync(join(agentDir, "models.json"), "my settings");
    writeFileSync(join(agentDir, "memory/lessons.md"), "my notes");
    await runInit(agentDir, templates);
    expect(readFileSync(join(agentDir, "agents/reporter.md"), "utf8")).toContain("report_write");
    expect(readFileSync(join(agentDir, "agents/rs-analyst.md"), "utf8")).toBe("custom role");
    expect(readFileSync(join(agentDir, "models.json"), "utf8")).toBe("my settings");
    expect(readFileSync(join(agentDir, "memory/lessons.md"), "utf8")).toBe("my notes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

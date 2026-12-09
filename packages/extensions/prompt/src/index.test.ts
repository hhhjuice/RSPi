import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import prompt from "./index.js";

const origArgv1 = process.argv[1];
const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.argv[1] = origArgv1;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("injects builtin SYSTEM.md when customPrompt is absent, preserves appendSystemPrompt and caches read", async () => {
  const distDir = makeTempDir("rspi-prompt-dist-");
  const systemPath = join(distDir, "SYSTEM.md");
  writeFileSync(systemPath, "You are RSPi builtin prompt.\n");
  process.argv[1] = join(distDir, "bin.js");

  const h = extensionHarness(prompt, "/tmp");
  const firstEvent = {
    systemPromptOptions: {
      customPrompt: undefined as string | undefined,
      appendSystemPrompt: "Project addendum",
      sections: { rspi_assets: "a1" } as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", firstEvent);
  expect(firstEvent.systemPromptOptions.customPrompt).toBe("You are RSPi builtin prompt.");
  expect(firstEvent.systemPromptOptions.appendSystemPrompt).toBe("Project addendum");
  expect(firstEvent.systemPromptOptions.sections.rspi_assets).toBe("a1");
  expect(h.ui.notify).not.toHaveBeenCalled();

  // Overwriting disk file confirms the builtin prompt is cached after first read
  writeFileSync(systemPath, "Updated on disk");
  const secondEvent = {
    systemPromptOptions: {
      customPrompt: "   ",
      appendSystemPrompt: "Role addendum",
      sections: {} as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", secondEvent);
  expect(secondEvent.systemPromptOptions.customPrompt).toBe("You are RSPi builtin prompt.");
  expect(secondEvent.systemPromptOptions.appendSystemPrompt).toBe("Role addendum");
});

test("preserves existing customPrompt and warns when builtin SYSTEM.md is missing", async () => {
  const missingDist = makeTempDir("rspi-prompt-missing-");
  process.argv[1] = join(missingDist, "bin.js");

  const h = extensionHarness(prompt, "/tmp");
  const customEvent = {
    systemPromptOptions: {
      customPrompt: "User custom prompt",
      appendSystemPrompt: "Keep me",
      sections: {} as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", customEvent);
  expect(customEvent.systemPromptOptions.customPrompt).toBe("User custom prompt");
  expect(customEvent.systemPromptOptions.appendSystemPrompt).toBe("Keep me");
  expect(h.ui.notify).not.toHaveBeenCalled();

  const fallbackEvent = {
    systemPromptOptions: {
      customPrompt: undefined as string | undefined,
      appendSystemPrompt: "Keep me too",
      sections: {} as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", fallbackEvent);
  expect(fallbackEvent.systemPromptOptions.customPrompt).toBeUndefined();
  expect(fallbackEvent.systemPromptOptions.appendSystemPrompt).toBe("Keep me too");
  expect(h.ui.notify).toHaveBeenCalledWith(expect.stringContaining("SYSTEM.md"), "warning");
});

test("injects runtime facts and parent-only workflow in rspi_env without duplicate Workspace line", async () => {
  const distDir = makeTempDir("rspi-prompt-env-");
  writeFileSync(join(distDir, "SYSTEM.md"), "Builtin RSPi prompt");
  process.argv[1] = join(distDir, "bin.js");

  const h = extensionHarness(prompt, "/tmp/project");
  const parentSections: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: parentSections } });
  expect(parentSections.rspi_env).toContain("Response language: zh-CN");
  expect(parentSections.rspi_env).toContain("Role: parent session");
  expect(parentSections.rspi_env).toContain("plan_create");
  expect(parentSections.rspi_env).toContain("dispatch");
  expect(parentSections.rspi_env).toContain("report_write");
  expect(parentSections.rspi_env).not.toContain("Workspace:");

  vi.stubEnv("RSPI_SUBAGENT", "1");
  vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
  const childSections: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: childSections } });
  expect(childSections.rspi_env).toContain("Response language: zh-CN");
  expect(childSections.rspi_env).toContain("Step directory: outputs/t1/steps/s1");
  expect(childSections.rspi_env).not.toContain("Role: parent session");
  expect(childSections.rspi_env).not.toContain("plan_create");
  expect(childSections.rspi_env).not.toContain("dispatch");
  expect(childSections.rspi_env).not.toContain("report_write");
  expect(childSections.rspi_env).not.toContain("Workspace:");
});

test("resolves symlinked process.argv[1] to load sibling builtin SYSTEM.md", async () => {
  const realDist = makeTempDir("rspi-prompt-real-dist-");
  const linkDir = makeTempDir("rspi-prompt-link-bin-");
  writeFileSync(join(realDist, "SYSTEM.md"), "Symlinked RSPi builtin prompt.\n");
  writeFileSync(join(realDist, "bin.js"), "#!/usr/bin/env node\n");
  const symlinkPath = join(linkDir, "rspi");
  symlinkSync(join(realDist, "bin.js"), symlinkPath);
  process.argv[1] = symlinkPath;

  const h = extensionHarness(prompt, "/tmp");
  const event = {
    systemPromptOptions: {
      customPrompt: undefined as string | undefined,
      sections: {} as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", event);
  expect(event.systemPromptOptions.customPrompt).toBe("Symlinked RSPi builtin prompt.");
  expect(h.ui.notify).not.toHaveBeenCalled();
});

test("logs builtin SYSTEM.md error to console.error when ctx.hasUI is false", async () => {
  const missingDist = makeTempDir("rspi-prompt-no-ui-");
  process.argv[1] = join(missingDist, "bin.js");

  const h = extensionHarness(prompt, "/tmp");
  (h.ctx as { hasUI: boolean }).hasUI = false;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const event = {
    systemPromptOptions: {
      customPrompt: undefined as string | undefined,
      sections: {} as Record<string, string>,
    },
  };
  await h.emit("before_agent_start", event);
  expect(event.systemPromptOptions.customPrompt).toBeUndefined();
  expect(h.ui.notify).not.toHaveBeenCalled();
  expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("SYSTEM.md"));
});

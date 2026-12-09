import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import prompt from "./index.js";

const tmp = makeTempDirs(), origArgv1 = process.argv[1];
afterEach(() => { process.argv[1] = origArgv1; vi.unstubAllEnvs(); vi.restoreAllMocks(); tmp.clean(); });

test("injects & caches builtin SYSTEM.md (including via symlink), preserves customPrompt/appendSystemPrompt, and warns when missing", async () => {
  const dist = tmp.create("rspi-prompt-dist-"), linkDir = tmp.create("rspi-prompt-link-");
  const sysPath = join(dist, "SYSTEM.md");
  writeFileSync(sysPath, "Builtin prompt.\n"); writeFileSync(join(dist, "bin.js"), "#!/usr/bin/env node\n");
  const sym = join(linkDir, "rspi"); symlinkSync(join(dist, "bin.js"), sym);
  process.argv[1] = sym;

  const h = extensionHarness(prompt, "/tmp");
  const e1 = { systemPromptOptions: { customPrompt: undefined as string | undefined, appendSystemPrompt: "Addendum", sections: { rspi_assets: "a1" } as Record<string, string> } };
  await h.emit("before_agent_start", e1);
  expect(e1.systemPromptOptions).toMatchObject({ customPrompt: "Builtin prompt.", appendSystemPrompt: "Addendum", sections: { rspi_assets: "a1" } });

  writeFileSync(sysPath, "Changed"); // cached
  const e2 = { systemPromptOptions: { customPrompt: "   ", appendSystemPrompt: "Role", sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", e2);
  expect(e2.systemPromptOptions).toMatchObject({ customPrompt: "Builtin prompt.", appendSystemPrompt: "Role" });

  process.argv[1] = join(tmp.create("rspi-prompt-missing-"), "bin.js");
  const eCustom = { systemPromptOptions: { customPrompt: "User prompt", appendSystemPrompt: "Keep", sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", eCustom);
  expect(eCustom.systemPromptOptions).toMatchObject({ customPrompt: "User prompt", appendSystemPrompt: "Keep" });
  expect(h.ui.notify).not.toHaveBeenCalled();

  const eMiss = { systemPromptOptions: { customPrompt: undefined as string | undefined, appendSystemPrompt: "Keep2", sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", eMiss);
  expect(eMiss.systemPromptOptions.customPrompt).toBeUndefined();
  expect(h.ui.notify).toHaveBeenCalledWith(expect.stringContaining("SYSTEM.md"), "warning");

  (h.ctx as { hasUI: boolean }).hasUI = false;
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  await h.emit("before_agent_start", { systemPromptOptions: { customPrompt: undefined, sections: {} } });
  expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("SYSTEM.md"));
});

test("injects parent workflow in rspi_env only for parent session and omits Workspace line", async () => {
  const dist = tmp.create("rspi-prompt-env-");
  writeFileSync(join(dist, "SYSTEM.md"), "Builtin"); process.argv[1] = join(dist, "bin.js");
  const h = extensionHarness(prompt, "/tmp/project");
  const pSec: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: pSec } });
  for (const s of ["Response language: zh-CN", "Role: parent session", "plan_create", "dispatch", "report_write"]) expect(pSec.rspi_env).toContain(s);
  expect(pSec.rspi_env).not.toContain("Workspace:");

  vi.stubEnv("RSPI_SUBAGENT", "1"); vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
  const cSec: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: cSec } });
  expect(cSec.rspi_env).toContain("Step directory: outputs/t1/steps/s1");
  for (const s of ["Role: parent session", "plan_create", "dispatch", "report_write", "Workspace:"]) expect(cSec.rspi_env).not.toContain(s);
});

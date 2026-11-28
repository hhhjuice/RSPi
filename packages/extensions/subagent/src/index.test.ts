import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import subagent, { runChild } from "./index.js";

afterEach(() => vi.unstubAllEnvs());

test("children cannot register dispatch or subagent prompt section", () => {
  vi.stubEnv("RSPI_SUBAGENT", "1");
  const h = extensionHarness(subagent, "/tmp");
  expect(h.tools.has("dispatch")).toBe(false);
});

test("injects available subagent roles into before_agent_start and gates project overrides by trust", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-subagent-prompt-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  try {
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    writeFileSync(
      join(agentDir, "agents", "global-helper.md"),
      "---\nname: global-helper\ndescription: Global spectral assistant\ntools: read,geo_* # allow inspection\nmaxTurns: 14 # turn budget\n---\nHelp with global spectral checks.\n",
    );
    writeFileSync(
      join(cwd, ".pi", "agents", "project-only.md"),
      "---\nname: project-only\ndescription: Project specialized role\ntools: read,geo_view\nmaxTurns: 9\n---\nProject-only instructions.\n",
    );
    writeFileSync(
      join(cwd, ".pi", "agents", "data-inspector.md"),
      "---\nname: data-inspector\ndescription: Project overridden inspector\ntools: read\nmaxTurns: 6\n---\nOverride inspector.\n",
    );

    const h = extensionHarness(subagent, cwd);
    const untrustedSections: Record<string, string> = {};
    await h.emit("before_agent_start", { systemPromptOptions: { sections: untrustedSections } });
    expect(untrustedSections.rspi_subagents).toContain(
      "global-helper: Global spectral assistant (tools: read,geo_*; maxTurns: 14)",
    );
    expect(untrustedSections.rspi_subagents).toContain("data-inspector");
    expect(untrustedSections.rspi_subagents).not.toContain("project-only");
    expect(untrustedSections.rspi_subagents).not.toContain("Project overridden inspector");

    h.ctx.isProjectTrusted = () => true;
    const trustedSections: Record<string, string> = {};
    await h.emit("before_agent_start", { systemPromptOptions: { sections: trustedSections } });
    expect(trustedSections.rspi_subagents).toContain("global-helper");
    expect(trustedSections.rspi_subagents).toContain("project-only");
    expect(trustedSections.rspi_subagents).toContain("Project overridden inspector");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tracks a real child JSON stream, usage, final message and termination", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-child-"));
  try {
    const cli = join(cwd, "child.mjs");
    writeFileSync(
      cli,
      'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"勘查完毕"}],usage:{input:8,output:3,totalTokens:11}}}));',
    );
    const result = await runChild({ cli, cwd, args: [], env: {}, maxTurns: 3 });
    expect(result).toMatchObject({ summary: "勘查完毕", tokens: 11 });
    writeFileSync(
      cli,
      'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:"provider failed",content:[],usage:{totalTokens:7}}}));',
    );
    await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3 })).rejects.toMatchObject({
      usage: { totalTokens: 7 },
    });
    writeFileSync(cli, "setInterval(()=>{}, 500);");
    await expect(
      runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, signal: AbortSignal.timeout(200) }),
    ).rejects.toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import subagent, { runChild } from "./index.js";

afterEach(() => vi.unstubAllEnvs());

test("children cannot register dispatch", () => {
  vi.stubEnv("RSPI_SUBAGENT", "1");
  expect(extensionHarness(subagent, "/tmp").tools.has("dispatch")).toBe(false);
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

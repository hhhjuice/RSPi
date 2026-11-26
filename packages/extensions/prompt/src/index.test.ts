import { expect, test } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import prompt from "./index.js";

test("adds the workspace and language while preserving earlier Pi prompt sections", async () => {
  const h = extensionHarness(prompt, "/tmp");
  const sections: Record<string, string> = { rspi_assets: "a1" };
  await h.emit("before_agent_start", { systemPromptOptions: { sections } });
  expect(sections.rspi_env).toContain("/tmp");
  expect(sections.rspi_env).toContain("zh-CN");
  expect(sections.rspi_assets).toBe("a1");
});

import test from "node:test";
import assert from "node:assert/strict";
import { preflight } from "./preflight.mjs";

const input = { pre_image_path: "demo/pre.png", post_image_path: "demo/post.png" };
function probes(secondRoot) {
  const names = ["global_shift", "cloud_occlusion"];
  const tools = names.map(name => ({ name: "mcp__dora_review__review_probe_" + name }));
  return {
    tools,
    async executeTool(name) {
      const i = tools.findIndex(t => t.name === name);
      const root = i ? secondRoot : "D:\\inputs";
      return { structuredContent: {
        tool: "review.probe_" + names[i],
        pre_image_path: root + "\\demo\\pre.png", post_image_path: root + "\\demo\\post.png",
        dx: 0, dy: -1, peak_snr: 8, confidence: 0.1, scene_score: 0, building_scores: {},
      } };
    },
  };
}

test("accept resolved relative paths only when both probes agree", async () => {
  const service = probes("D:\\inputs");
  const result = await preflight(service, undefined, input);
  assert.equal(result.alignment, "unconfirmed");
  await assert.rejects(preflight(probes("E:\\other"), undefined, input));
  await assert.rejects(preflight(service, undefined, { ...input, pre_image_path: "other/pre.png" }));
  await assert.rejects(preflight(service, undefined, { ...input, pre_image_path: "E:/demo/pre.png" }));
});

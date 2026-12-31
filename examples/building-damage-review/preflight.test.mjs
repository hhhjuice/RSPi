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

function customProbes(shiftExtra = {}, cloudExtra = {}) {
  const tools = [
    { name: "mcp__dora_review__review_probe_global_shift" },
    { name: "mcp__dora_review__review_probe_cloud_occlusion" },
  ];
  return {
    tools,
    async executeTool(name) {
      if (name.endsWith("global_shift")) {
        return { structuredContent: {
          tool: "review.probe_global_shift", ...input,
          dx: 0, dy: 0, peak_snr: 12, confidence: 0.9, ...shiftExtra,
        } };
      }
      return { structuredContent: {
        tool: "review.probe_cloud_occlusion", ...input,
        scene_score: 0.02, building_scores: {}, ...cloudExtra,
      } };
    },
  };
}

test("classify alignment, cloud_flag, and sorted suspect_ids accurately and reject invalid boxes or stubs", async () => {
  const clean = await preflight(customProbes({ dx: 2, dy: 2, confidence: 0.8 }, {
    scene_score: 0.07, building_scores: { b2: 0.3, b1: 0.5, b3: 0.29 },
  }), undefined, { ...input, boxes: { b2: [0, 0, 10, 10], b1: [10, 10, 20, 20], b3: [20, 20, 30, 30] } });
  assert.equal(clean.alignment, "no_large_shift_detected");
  assert.equal(clean.cloud_flag, false);
  assert.deepEqual(clean.suspect_ids, ["b1", "b2"]);

  const shiftedCloudy = await preflight(customProbes({ dx: 3, dy: 0, confidence: 0.55 }, {
    scene_score: 0.08, building_scores: {},
  }), undefined, input);
  assert.equal(shiftedCloudy.alignment, "shift_suspected");
  assert.equal(shiftedCloudy.cloud_flag, true);

  await assert.rejects(preflight(customProbes(), undefined, { ...input, boxes: { b1: [10, 10, 10, 20] } }), /Invalid building box/);
  await assert.rejects(preflight(customProbes({ dx: 17 }), undefined, { ...input, max_shift: 16 }), /Incomplete or invalid/);
  await assert.rejects(preflight(customProbes({ is_stub: true }), undefined, input), /Mismatched probe result/);
  await assert.rejects(preflight(customProbes({}, { building_scores: { b1: 0.5 } }), undefined, input), /Incomplete or invalid/);
});

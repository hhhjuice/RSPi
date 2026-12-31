import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { checkSummary, fetchBundle, fitPlan, spatialInputs } from "./evidence.mjs";

const plan = {
  target_focus: "priority", max_context_jobs: 12,
  queue_weights: { uncertainty: 1, destroyed: 2, priority: 1 }, reason: "优先复核通道",
};

function checkBudget(count, percent, budget) {
  const input = { scene_id: "demo", percent };
  const hash = "0".repeat(64);
  checkSummary({ ...input, count, budget, token: "a".repeat(32),
    images: [hash, hash], footprints: hash, model: hash }, input);
}

test("accept exact full budgets at floating-point rounding boundaries", () => {
  for (const [count, expected] of [[1660, 249], [3220, 483], [3320, 498]]) {
    checkBudget(count, 100, expected);
    assert.throws(() => checkBudget(count, 100, expected + 1), /场景预算不符/);
  }
});

test("round up before scaling, floor the percentage, and keep at least one unit", () => {
  for (const [count, percent, expected] of [
    [1, 1, 1], [42, 100, 15], [100, 100, 15], [101, 50, 8],
    [1659, 100, 249], [1660, 50, 124], [1661, 100, 250], [5000, 100, 750],
  ]) {
    checkBudget(count, percent, expected);
    assert.throws(() => checkBudget(count, percent, expected - 1), /场景预算不符/);
  }
});

test("send only four plan fields and reserve the road cost", () => {
  assert.deepEqual(fitPlan({ ...plan, obsolete: false }, 6), { ...plan, max_context_jobs: 2 });
  assert.equal(fitPlan(plan, 4).max_context_jobs, 4);
  assert.throws(() => fitPlan({ ...plan, reason: " " }, 6));
  assert.throws(() => fitPlan({ ...plan, queue_weights: { ...plan.queue_weights, priority: -1 } }, 6));
});

test("decode pages independently and reject mismatched digests and tickets", async () => {
  const data = { queue: ["demo"] };
  const body = deflateSync(JSON.stringify(data));
  const manifest = {
    pages: 2, bytes: body.length, token: "ticket",
    sha256: createHash("sha256").update(body).digest("hex"),
  };
  const page = index => ({
    index, token: "ticket", data: (index ? body.subarray(7) : body.subarray(0, 7)).toString("base64"),
  });
  assert.deepEqual(await fetchBundle(manifest, page), data);
  await assert.rejects(fetchBundle({ ...manifest, sha256: "0".repeat(64) }, page));
  await assert.rejects(fetchBundle(manifest, i => ({ ...page(i), token: "other" })));
});

test("accept absolute remote paths without accepting traversal or guessed units", () => {
  const fixture = {
    scene_id: "demo", pending_count: 1, destroyed_count: 2, pixel_size_m: 0.8,
    pre_image_path: "D:/input/pre.png", post_image_path: "D:/input/post.png",
    reviewed_vector_path: "/jobs/b.geojson", destroyed_vector_path: "/jobs/d.geojson",
  };
  const spatial = extra => spatialInputs({ ...fixture, ...extra }, "demo", { pending: new Set(["a"]), destroyed: 2 });
  assert.equal(spatial({}).spatial.pre_image_path, fixture.pre_image_path);
  assert.throws(() => spatial({ pre_image_path: "/jobs/../pre.png" }));
  assert.throws(() => spatial({ pre_image_path: "relative.png" }));
  assert.throws(() => spatial({ pixel_size_m: null }));
  assert.equal(spatial({ pixel_size_m: null, destroyed_vector_path: null }).spatial.pixel_size_m, null);
});

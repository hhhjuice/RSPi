import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { checkSummary, fetchBundle, fitPlan, spatialInputs, verify } from "./evidence.mjs";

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

function validBundle() {
  const hash = "0".repeat(64);
  const meta = {
    scene_id: "demo", percent: 100, count: 10, budget: 15, token: "a".repeat(32),
    images: [hash, "1".repeat(64)], footprints: hash, model: hash,
    quality: { alignment_confirmed: true },
  };
  const activePlan = fitPlan({
    target_focus: "balanced", max_context_jobs: 5,
    queue_weights: { uncertainty: 1, destroyed: 2, priority: 1 }, reason: "核查高风险目标",
  }, meta.budget);
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: `b${i}`, initial: i === 0 ? 3 : 1, final: i === 0 ? 3 : (i === 1 ? 2 : 1),
    risk: i === 1 ? 0.9 : 0.1, destroyed: i === 0 ? 0.9 : 0.1, priority: i === 1 ? 1 : 0,
    hold: false, vision_hold: false,
    evidence: i === 1 ? [{ id: "job1", targeted: false, edge_margin_px: 32 }] : [],
  }));
  const geometry = Object.fromEntries(rows.map(r => [r.id, { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }]));
  const data = {
    mode: "combined", budget: 15, spent: 1,
    summary: { ...meta },
    plan: { ...activePlan, road_cost: 0 },
    actions: [{ id: "job1", method: "context", requested_id: "b1", box: [0, 0, 512, 512], cost: 1 }],
    blocked: [], frozen: [], vision: {},
    rows, geometry, queue: ["b1"],
  };
  return { meta, activePlan, data };
}

test("verify rejects missing quality, non-string action ids, prototype vision bypass, missing edge_margin_px, and joined images", () => {
  const base = validBundle();
  assert.deepEqual(verify(base.meta, base.activePlan, base.data), { pending: new Set(["b1"]), destroyed: 1 });

  // Missing summary.quality must be rejected before publish()
  const noQuality = validBundle();
  delete noQuality.data.summary.quality;
  assert.throws(() => verify(noQuality.meta, noQuality.activePlan, noQuality.data));

  // Undefined action.id must not match identifier regex via String(undefined) === "undefined"
  const undefAction = validBundle();
  undefAction.data.actions[0].id = undefined;
  undefAction.data.rows[1].evidence = [{ id: undefined, targeted: true }];
  assert.throws(() => verify(undefAction.meta, undefAction.activePlan, undefAction.data), /动作编号重复或无效/);

  // Prototype property names like "toString" must not bypass data.vision own-property check
  const protoVision = validBundle();
  protoVision.data.rows[2].id = "toString";
  protoVision.data.geometry.toString = protoVision.data.geometry.b2;
  delete protoVision.data.geometry.b2;
  protoVision.data.rows[2].evidence = [{ id: "vlm", targeted: true }];
  assert.throws(() => verify(protoVision.meta, protoVision.activePlan, protoVision.data), /存在无法追溯的证据/);

  // Missing/non-finite edge_margin_px on untargeted evidence must be rejected
  const missingMargin = validBundle();
  missingMargin.data.rows[1].evidence = [{ id: "job1", targeted: false }];
  assert.throws(() => verify(missingMargin.meta, missingMargin.activePlan, missingMargin.data), /存在无法追溯的证据/);

  // Comma-joined single-element images array must not match two hashes
  const joinedImages = validBundle();
  joinedImages.data.summary.images = [joinedImages.meta.images.join(",")];
  assert.throws(() => verify(joinedImages.meta, joinedImages.activePlan, joinedImages.data), /复核证据来自不同输入/);

  // Non-object vision entry must be rejected cleanly with validation error
  const badVision = validBundle();
  badVision.data.frozen = ["b2"];
  badVision.data.queue = ["b2"];
  badVision.data.vision = { b2: null };
  assert.throws(() => verify(badVision.meta, badVision.activePlan, badVision.data), /遮挡说明不能用于直接改判/);
});

test("verify enforces locked/monotonic grades, action budgets, VLM rules, untargeted margin, and queue ranking", () => {
  // Frozen building cannot change grade
  const frozenChanged = validBundle();
  frozenChanged.data.frozen = ["b2"];
  frozenChanged.data.queue = ["b2"];
  frozenChanged.data.rows[2].final = 2;
  assert.throws(() => verify(frozenChanged.meta, frozenChanged.activePlan, frozenChanged.data), /建筑判级或轮廓无效/);

  // Initial grade 3 cannot downgrade
  const downgraded = validBundle();
  downgraded.data.rows[0].final = 2;
  assert.throws(() => verify(downgraded.meta, downgraded.activePlan, downgraded.data), /建筑判级或轮廓无效/);

  // Vision entry cannot include grade/confidence or target non-frozen building
  const vlmGrade = validBundle();
  vlmGrade.data.frozen = ["b2"];
  vlmGrade.data.queue = ["b2"];
  vlmGrade.data.vision = { b2: { note: "cloud", grade: 2 } };
  assert.throws(() => verify(vlmGrade.meta, vlmGrade.activePlan, vlmGrade.data), /遮挡说明不能用于直接改判/);

  // Untargeted evidence with edge_margin_px < 32 is rejected
  const smallMargin = validBundle();
  smallMargin.data.rows[1].evidence = [{ id: "job1", targeted: false, edge_margin_px: 31 }];
  assert.throws(() => verify(smallMargin.meta, smallMargin.activePlan, smallMargin.data), /存在无法追溯的证据/);

  // Duplicate context window, non-context action, or wrong cost is rejected
  const dupWindow = validBundle();
  dupWindow.data.actions.push({ id: "job2", method: "context", requested_id: "b2", box: [0, 0, 512, 512], cost: 1 });
  dupWindow.data.spent = 2;
  assert.throws(() => verify(dupWindow.meta, dupWindow.activePlan, dupWindow.data), /局部检查窗口或成本错误/);

  const wrongMethod = validBundle();
  wrongMethod.data.actions[0].method = "other";
  assert.throws(() => verify(wrongMethod.meta, wrongMethod.activePlan, wrongMethod.data), /非计划动作/);

  const wrongCost = validBundle();
  wrongCost.data.actions[0].cost = 2;
  wrongCost.data.spent = 2;
  assert.throws(() => verify(wrongCost.meta, wrongCost.activePlan, wrongCost.data), /局部检查窗口或成本错误/);

  // Queue ranking prioritizes hold over score and respects 10% cap
  const held = validBundle();
  held.data.rows[3].hold = true;
  held.data.queue = ["b3"];
  const heldRes = verify(held.meta, held.activePlan, held.data);
  assert.equal(heldRes.pending.has("b3"), true);
  assert.throws(() => verify(held.meta, held.activePlan, { ...held.data, queue: ["b1"] }), /送审名单与预算或排序不符/);
});

test("spatialInputs rewrites upload aliases only when uploadRoot is configured", () => {
  const aliased = {
    scene_id: "demo", pending_count: 1, destroyed_count: 1, pixel_size_m: 0.8,
    pre_image_path: "/work/jobs/uploads/demo/pre.png",
    post_image_path: "/work/jobs/uploads/demo/post.png",
    reviewed_vector_path: "/work/jobs/uploads/demo/b.geojson",
    destroyed_vector_path: "/work/jobs/uploads/demo/d.geojson",
  };
  const totals = { pending: new Set(["b0"]), destroyed: 1 };
  const unmapped = spatialInputs(aliased, "demo", totals, null);
  assert.equal(unmapped.spatial, null);
  assert.match(unmapped.warning, /未配置服务端映射/);
  const mapped = spatialInputs(aliased, "demo", totals, "/srv/dora/uploads/");
  assert.equal(mapped.warning, null);
  assert.equal(mapped.spatial.pre_image_path, "/srv/dora/uploads/demo/pre.png");
});

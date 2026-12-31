import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "./publish.mjs";

function makeBundle(overrides = {}) {
  const geometry = {
    b0: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
  };
  return {
    mode: "combined", budget: 15, spent: 1,
    summary: {
      scene_id: "demo", count: 1, percent: 100, budget: 15, token: "a".repeat(32),
      images: ["0".repeat(64), "1".repeat(64)], footprints: "0".repeat(64), model: "0".repeat(64),
      quality: { alignment_confirmed: true },
    },
    blocked: [], frozen: [], queue: [],
    rows: [{ id: "b0", initial: 1, final: 3, risk: 0.2, destroyed: 0.9, priority: 0, hold: false, vision_hold: false, evidence: [] }],
    geometry,
    ...overrides,
  };
}

test("publish rejects missing summary.quality before creating files, assets, or session entries", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-bdr-publish-"));
  try {
    const entries = [];
    const pi = { appendEntry: (type, data) => entries.push({ type, data }) };
    const ctx = { cwd, sessionManager: { getBranch: () => [] } };
    const bad = makeBundle();
    delete bad.summary.quality;

    await assert.rejects(
      publish(pi, ctx, "call-1", bad, { pending: new Set(), destroyed: 1 }, { spatial: null, warning: null }),
      /质量摘要/,
    );
    assert.equal(existsSync(join(cwd, "outputs")), false);
    assert.equal(existsSync(join(cwd, ".pi", "rspi", "index.db")), false);
    assert.equal(entries.length, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("publish archives verified artifacts and emits reportArgs on valid input", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-bdr-publish-ok-"));
  try {
    const entries = [];
    const pi = { appendEntry: (type, data) => entries.push({ type, data }) };
    const ctx = { cwd, sessionManager: { getBranch: () => [] } };
    const receipt = await publish(
      pi, ctx, "call-2", makeBundle(),
      { pending: new Set(), destroyed: 1 },
      { spatial: null, warning: "服务未返回空间结果，只能归档逐栋复核。" },
    );
    assert.equal(receipt.status, "review_archived");
    assert.equal(existsSync(join(cwd, receipt.table)), true);
    assert.equal(existsSync(join(cwd, receipt.vector)), true);
    assert.equal(existsSync(join(cwd, receipt.evidence)), true);
    assert.equal(entries.some(e => e.type === "rspi-asset"), true);
    assert.equal(receipt.reportArgs.taskId, receipt.taskId);
    assert.deepEqual(receipt.reportArgs.findings[0].assets, [receipt.evidenceAssetId]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

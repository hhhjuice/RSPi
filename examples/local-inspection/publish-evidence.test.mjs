import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { getAsset, getAssetFiles, setSessionCollaborationMode } from "../../packages/core/dist/index.js";
import { currentTask, saveTask } from "../../packages/core/dist/task-store.js";
import registerImageInspection from "./inspect-image.mjs";
import publishInspectionEvidence, { inspectionReport, maskPreview } from "./publish-evidence.mjs";

const sessionId = "0123456789abcdef0123456789abcdef";

function fixture(t, { closed = true, trusted = true } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-local-evidence-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = join(cwd, "outputs", "local-inspection", "sessions", sessionId);
  mkdirSync(run, { recursive: true });
  const put = (name, value) => writeFileSync(join(run, name), JSON.stringify(value) + "\n");
  const summary = {
    task_id: sessionId,
    status: "completed",
    task: {
      question: "定位最大足球场",
      constraints: { mask_must_not_touch_boundary: true },
    },
    answer: {
      payload: { type: "box", bbox: [45, 63, 48, 65], candidate_id: "a001:d0" },
      evidence_refs: ["a001", "a002"],
    },
    cost: { cu_used: 21.3, steps_used: 3 },
  };
  put("session.json", { closed });
  put("run_summary.json", summary);
  put("trajectory.jsonl", { type: "final" });
  put("a001.result.json", { action_id: "a001", status: "success", tool_name: "airplane_detector" });
  put("a002.result.json", {
    action_id: "a002",
    status: "success",
    tool_name: "sam2_segmenter",
    structured: {
      segmentation_sets: [
        {
          source_action_id: "a000",
          transform: { origin: [45, 63], scale: 1 },
          segments: [
            {
              candidate_id: "a001:d0",
              area: 3,
              touches_source_boundary: false,
              bbox_global: [45, 63, 48, 65],
              rle: { size: [2, 3], counts: [1, 2, 2, 1] },
            },
          ],
        },
      ],
    },
  });

  const tools = new Map();
  const commands = new Map();
  const entries = [];
  const notifications = [];
  const pi = {
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    registerTool: (value) => {
      assert(!tools.has(value.name), `duplicate tool registration: ${value.name}`);
      tools.set(value.name, value);
    },
    registerCommand: (name, value) => commands.set(name, value),
  };
  publishInspectionEvidence(pi);
  const tool = tools.get("asset_publish_inspection_evidence");
  const context = {
    cwd,
    hasUI: true,
    ui: { notify: (message, level) => notifications.push({ message, level }) },
    isProjectTrusted: () => trusted,
    sessionManager: { getBranch: () => entries.slice() },
  };
  return {
    cwd,
    run,
    put,
    summary,
    pi,
    tools,
    commands,
    notifications,
    context,
    execute: (sid = sessionId) => tool.execute("test-call", { session_id: sid }, null, null, context),
  };
}

test("inspect-image and publish-evidence register independently without tool name conflicts", () => {
  const names = [];
  const pi = {
    registerTool: (tool) => {
      assert(!names.includes(tool.name), `duplicate tool ${tool.name}`);
      names.push(tool.name);
    },
    registerCommand: () => {},
  };
  registerImageInspection(pi);
  publishInspectionEvidence(pi);
  assert.deepEqual(names.sort(), ["asset_inspect_local_image", "asset_publish_inspection_evidence"]);
});

test("copies actual receipt fields, renders column-major RLE, and registers stable evidence IDs", async (t) => {
  const { cwd, execute } = fixture(t);
  const first = (await execute()).details;
  const second = (await execute()).details;
  assert.deepEqual(second, first);
  assert.equal(first.status, "completed");
  assert.equal(getAsset(cwd, first.evidenceAssetId).dataRole, "metadata");
  const files = getAssetFiles(cwd, first.evidenceAssetId)
    .map((file) => basename(file.path))
    .sort();
  assert.deepEqual(files, ["a001.result.json", "a002.result.json", "evidence.json", "run_summary.json", "trajectory.jsonl"]);

  const manifest = JSON.parse(readFileSync(join(cwd, first.manifestPath), "utf8"));
  assert.deepEqual(manifest.answer.payload.bbox, [45, 63, 48, 65]);
  assert.deepEqual(manifest.mask.transform.origin, [45, 63]);
  assert.equal(manifest.mask.candidateId, "a001:d0");
  assert.deepEqual(manifest.mask.sourceSize, [3, 2]);
  assert.deepEqual(manifest.mask.previewSize, [3, 2]);
  assert.deepEqual(manifest.mask.scale, [1, 1]);

  const view = getAsset(cwd, first.previewAssetId);
  assert.equal(view.dataRole, "display_only");
  assert.equal(view.spatial.crs, null);
  const mask = readFileSync(join(cwd, view.localPath));
  assert.deepEqual([mask.readUInt32BE(16), mask.readUInt32BE(20)], [3, 2]);
  const start = mask.indexOf("IDAT");
  const rows = inflateSync(mask.subarray(start + 4, start + 4 + mask.readUInt32BE(start - 4)));
  // Filter byte followed by the three grayscale samples on each row.
  assert.deepEqual([...rows], [0, 0, 255, 0, 0, 255, 0, 255]);
});

test("downscales masks larger than 1024px and records preview scale metadata", async (t) => {
  const { cwd, put, execute } = fixture(t);
  const big = maskPreview({ size: [2048, 1024], counts: [1024 * 1024, 1024 * 1024] });
  assert.equal(big.width, 512);
  assert.equal(big.height, 1024);
  assert.equal(big.scaleX, 0.5);
  assert.equal(big.scaleY, 0.5);

  put("a002.result.json", {
    action_id: "a002",
    status: "success",
    tool_name: "sam2_segmenter",
    structured: {
      segmentation_sets: [
        {
          source_action_id: "a000",
          transform: { origin: [0, 0], scale: 1 },
          segments: [
            {
              candidate_id: "a001:d0",
              area: 1024 * 1024,
              touches_source_boundary: false,
              bbox_global: [0, 0, 1024, 2048],
              rle: { size: [2048, 1024], counts: [1024 * 1024, 1024 * 1024] },
            },
          ],
        },
      ],
    },
  });
  const { details } = await execute();
  const manifest = JSON.parse(readFileSync(join(cwd, details.manifestPath), "utf8"));
  assert.deepEqual(manifest.mask.sourceSize, [1024, 2048]);
  assert.deepEqual(manifest.mask.previewSize, [512, 1024]);
  assert.deepEqual(manifest.mask.scale, [0.5, 0.5]);
});

test("respects mask_must_not_touch_boundary dynamically instead of hardcoding false", async (t) => {
  const { put, summary, execute } = fixture(t);
  put("a002.result.json", {
    action_id: "a002",
    status: "success",
    tool_name: "sam2_segmenter",
    structured: {
      segmentation_sets: [
        {
          source_action_id: "a000",
          transform: { origin: [45, 63], scale: 1 },
          segments: [
            {
              candidate_id: "a001:d0",
              area: 3,
              touches_source_boundary: true,
              bbox_global: [45, 63, 48, 65],
              rle: { size: [2, 3], counts: [1, 2, 2, 1] },
            },
          ],
        },
      ],
    },
  });

  // With mask_must_not_touch_boundary=true, boundary-touching mask is skipped.
  const strictRes = (await execute()).details;
  assert.equal(strictRes.previewAssetId, undefined);

  // Without that constraint, the boundary-touching mask is archived as display_only.
  put("run_summary.json", {
    ...summary,
    task: { question: "定位目标", constraints: { mask_must_not_touch_boundary: false } },
  });
  const relaxedRes = (await execute()).details;
  assert.ok(relaxedRes.previewAssetId);
});

test("keeps a partial receipt and creates no mask when evidence is insufficient", async (t) => {
  const { cwd, put, summary, execute } = fixture(t);
  put("run_summary.json", { ...summary, status: "partial", answer: { evidence_refs: ["a001"] } });
  const { details } = await execute();
  assert.equal(details.status, "partial");
  assert.equal(details.previewAssetId, undefined);
  const manifest = JSON.parse(readFileSync(join(cwd, details.manifestPath), "utf8"));
  assert.equal(manifest.mask, undefined);
});

test("rejects unfinished, mismatched, malformed, untrusted, and symlinked receipts", async (t) => {
  const untrusted = fixture(t, { trusted: false });
  await assert.rejects(untrusted.execute(), /受信任/);

  const { cwd, put, summary, execute } = fixture(t, { closed: false });
  await assert.rejects(execute(), /结束局部精查会话/);

  put("session.json", { closed: true });
  put("run_summary.json", { ...summary, task_id: "other" });
  await assert.rejects(execute(), /汇总与当前会话不匹配/);

  put("run_summary.json", { ...summary, answer: { evidence_refs: "a001" } });
  await assert.rejects(execute(), /evidence_refs/);

  const missingId = "ffffffffffffffffffffffffffffffff";
  await assert.rejects(execute(missingId), /找不到局部精查会话目录/);

  const outside = mkdtempSync(join(tmpdir(), "rspi-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const linkId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  symlinkSync(outside, join(cwd, "outputs", "local-inspection", "sessions", linkId));
  await assert.rejects(execute(linkId), /工作区之外|符号链接/);
});

test("planning mode cannot create a task, default mode cannot rewrite a completed task", async (t) => {
  const { context, execute, pi } = fixture(t);
  setSessionCollaborationMode(context.sessionManager, "plan");
  await assert.rejects(execute(), /默认模式/);
  assert.equal(currentTask(context), undefined);

  setSessionCollaborationMode(context.sessionManager, "default");
  const { details } = await execute();
  const task = currentTask(context);
  assert.equal(task.taskId, details.taskId);

  saveTask(pi, context, { ...task, status: "done" });
  await assert.rejects(execute(), /禁止覆盖/);
  assert.equal(currentTask(context).status, "done");
});

test("archives the road graph only if its bytes match the receipt and answer", async (t) => {
  const { cwd, put, execute, summary } = fixture(t);
  const graph = { nodes: [[0, 0], [1, 1]], edges: [[0, 1]] };
  const sha256 = createHash("sha256").update(JSON.stringify(graph) + "\n").digest("hex");
  put("run_summary.json", {
    ...summary,
    answer: {
      payload: { type: "road_graph", graph_action_id: "a003", sha256 },
      evidence_refs: ["a003"],
    },
  });
  put("a003.result.json", {
    action_id: "a003",
    status: "success",
    tool_name: "road_gap_edit",
    outputs: { graph_json: "a003.road_graph.json" },
    structured: { road_graph: { sha256 } },
  });
  put("a003.road_graph.json", {});
  await assert.rejects(execute(), /指纹/);

  put("a003.road_graph.json", graph);
  const { details } = await execute();
  assert(getAssetFiles(cwd, details.evidenceAssetId).some((f) => basename(f.path) === "a003.road_graph.json"));
});

test("slash command handles empty arguments, errors, and success notifications", async (t) => {
  const { commands, notifications, context } = fixture(t);
  const cmd = commands.get("inspection-evidence");
  assert.ok(cmd);

  await cmd.handler("   ", context);
  assert.equal(notifications.at(-1)?.level, "warning");
  assert.match(notifications.at(-1)?.message, /用法/);

  await cmd.handler("bad-id", context);
  assert.equal(notifications.at(-1)?.level, "warning");
  assert.match(notifications.at(-1)?.message, /归档失败/);

  await cmd.handler(sessionId, context);
  assert.equal(notifications.at(-1)?.level, "info");
  assert.match(notifications.at(-1)?.message, /局部精查 completed/);
});

test("skips registration inside subagent worker processes", (t) => {
  const prev = process.env.RSPI_SUBAGENT;
  process.env.RSPI_SUBAGENT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.RSPI_SUBAGENT;
    else process.env.RSPI_SUBAGENT = prev;
  });
  let registered = false;
  publishInspectionEvidence({
    registerTool: () => { registered = true; },
    registerCommand: () => { registered = true; },
  });
  assert.equal(registered, false);
});

test("bound report uses only registered evidence and optional real previews", () => {
  const report = (payload, preview, evidence = [{ tool: "detector" }]) =>
    inspectionReport({ answer: { payload } }, "t-7", "a8", preview, evidence);
  const empty = report({ type: "boxes", boxes: [] });
  assert.match(empty.summary, /0 /);
  assert.deepEqual(empty.views, []);
  assert.deepEqual(empty.findings[0].assets, ["a8"]);
  assert.deepEqual(report({ type: "box", bbox: [1, 2, 3, 4] }, "a9").views, ["a9"]);
  assert.match(report({ type: "count", count: 26 }).summary, /26/);

  const filtered = report({ type: "count", count: 3 }, undefined, [
    { tool: " detector " },
    { tool: "" },
    { tool: "   " },
    { tool: undefined },
    { tool: 42 },
    { tool: "detector" },
  ]);
  assert.deepEqual(filtered.methods, ["detector"]);

  for (const invalid of [
    { type: "count" },
    { type: "count", count: Number.NaN },
    { type: "count", count: "26" },
    { type: "box", bbox: [] },
    { type: "box", bbox: [1, 2, 3] },
    { type: "box", bbox: [1, 2, 3, "4"] },
  ]) {
    assert.equal(report(invalid).summary, "已归档局部精查结果");
  }
});

test("publishInspection attaches reportArgs only for completed bound runs", async (t) => {
  const unbound = fixture(t);
  assert.equal((await unbound.execute()).details.reportArgs, undefined);

  const blankHash = fixture(t);
  blankHash.put("run_summary.json", {
    ...blankHash.summary,
    task: { ...blankHash.summary.task, meta: { task_contract_sha256: "   " } },
  });
  assert.equal((await blankHash.execute()).details.reportArgs, undefined);

  const partialBound = fixture(t);
  partialBound.put("run_summary.json", {
    ...partialBound.summary,
    status: "partial",
    task: { ...partialBound.summary.task, meta: { task_contract_sha256: "abc123" } },
    answer: { evidence_refs: ["a001"] },
  });
  assert.equal((await partialBound.execute()).details.reportArgs, undefined);

  const withMask = fixture(t);
  withMask.put("a001.result.json", { action_id: "a001", status: "success" });
  withMask.put("run_summary.json", {
    ...withMask.summary,
    task: { ...withMask.summary.task, meta: { task_contract_sha256: "abc123" } },
  });
  const maskDetails = (await withMask.execute()).details;
  assert.equal(maskDetails.reportArgs.taskId, maskDetails.taskId);
  assert.deepEqual(maskDetails.reportArgs.findings[0].assets, [maskDetails.evidenceAssetId]);
  assert.deepEqual(maskDetails.reportArgs.views, [maskDetails.previewAssetId]);
  assert.deepEqual(maskDetails.reportArgs.methods, ["sam2_segmenter"]);

  const zeroBoxes = fixture(t);
  zeroBoxes.put("run_summary.json", {
    ...zeroBoxes.summary,
    task: { ...zeroBoxes.summary.task, meta: { task_contract_sha256: "abc123" } },
    answer: { payload: { type: "boxes", boxes: [] }, evidence_refs: ["a001"] },
  });
  const zeroDetails = (await zeroBoxes.execute()).details;
  assert.match(zeroDetails.reportArgs.summary, /0 /);
  assert.deepEqual(zeroDetails.reportArgs.views, []);
  assert.deepEqual(zeroDetails.reportArgs.findings[0].assets, [zeroDetails.evidenceAssetId]);
  assert.deepEqual(zeroDetails.reportArgs.methods, ["airplane_detector"]);
});

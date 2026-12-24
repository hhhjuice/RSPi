import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import {
  getTaskDir,
  openAssetFd,
  projectTarget,
  sessionCollaborationMode,
  upsertAssetAsync,
  writeProjectFile,
} from "../../packages/core/dist/index.js";
import { activeTaskId, ensureTask, readTask } from "../../packages/core/dist/task-store.js";
import { grayscalePng } from "./preview.mjs";

const { Type } = createRequire(new URL("../../packages/core/package.json", import.meta.url))("typebox");

const SESSION_PATTERN = "^[0-9a-f]{32}$";
const SESSION_ROOT = "outputs/local-inspection/sessions";
const TOOL_NAME = "asset_publish_inspection_evidence";
const ENTRY_TYPE = "rspi-local-inspection";
const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;

function readBoundedFile(runDir, name) {
  const fd = openAssetFd(runDir, name, []);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`局部精查回执文件无效：${name}`);
    if (info.size > MAX_RECEIPT_BYTES) throw new Error(`局部精查回执文件过大：${name}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function maskPreview(rle) {
  if (!Array.isArray(rle?.size) || rle.size.length !== 2) throw new Error("局部精查掩膜的 RLE 尺寸无效");
  const [sourceHeight, sourceWidth] = rle.size;
  const pixels = sourceHeight * sourceWidth;
  if (
    !Number.isSafeInteger(pixels) ||
    !Number.isSafeInteger(sourceHeight) ||
    !Number.isSafeInteger(sourceWidth) ||
    sourceHeight < 1 ||
    sourceWidth < 1 ||
    !Array.isArray(rle.counts) ||
    rle.counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
    rle.counts.reduce((sum, count) => sum + count, 0) !== pixels
  ) {
    throw new Error("局部精查掩膜的 RLE 尺寸或长度无效");
  }

  const scale = Math.min(1, 1024 / Math.max(sourceHeight, sourceWidth));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const pixelsOut = Buffer.alloc(width * height);
  let run = 0;
  let runEnd = rle.counts[0];
  // The external service encodes columns consecutively and starts with a background run.
  for (let x = 0; x < width; x++) {
    const column = Math.floor((x * sourceWidth) / width) * sourceHeight;
    for (let y = 0; y < height; y++) {
      const index = column + Math.floor((y * sourceHeight) / height);
      while (index >= runEnd) runEnd += rle.counts[++run];
      pixelsOut[y * width + x] = run % 2 === 1 ? 255 : 0;
    }
  }
  return {
    bytes: grayscalePng(pixelsOut, width, height),
    width,
    height,
    sourceWidth,
    sourceHeight,
    scaleX: width / sourceWidth,
    scaleY: height / sourceHeight,
  };
}

function readRun(cwd, sessionId) {
  if (!new RegExp(SESSION_PATTERN).test(sessionId)) throw new Error("无效的局部精查 session_id");
  const expected = join(realpathSync(cwd), SESSION_ROOT, sessionId);
  const run = projectTarget(cwd, expected);
  if (run !== expected) throw new Error("局部精查会话目录包含符号链接");
  if (!existsSync(run)) throw new Error(`找不到局部精查会话目录：${sessionId}`);

  const load = (name) => readBoundedFile(run, name);
  const session = JSON.parse(load("session.json").toString("utf8"));
  if (session?.closed !== true) throw new Error("请先调用 rs_inspection_finish 结束局部精查会话");
  const summaryBytes = load("run_summary.json");
  const summary = JSON.parse(summaryBytes.toString("utf8"));
  if (summary?.task_id !== sessionId || !["completed", "partial"].includes(summary.status)) {
    throw new Error("局部精查汇总与当前会话不匹配");
  }

  const rawRefs = summary.answer?.evidence_refs;
  if (rawRefs !== undefined && !Array.isArray(rawRefs)) {
    throw new Error("局部精查汇总的 evidence_refs 格式无效");
  }

  const files = [
    { name: "run_summary.json", bytes: summaryBytes },
    { name: "trajectory.jsonl", bytes: load("trajectory.jsonl") },
  ];
  const evidence = [];
  let mask;
  const target = summary.answer?.payload?.candidate_id;
  const requireInterior =
    summary.task?.constraints?.mask_must_not_touch_boundary === true ||
    summary.constraints?.mask_must_not_touch_boundary === true;

  for (const actionId of new Set(rawRefs ?? [])) {
    if (typeof actionId !== "string" || !/^a[0-9]+$/.test(actionId)) {
      throw new Error("局部精查汇总含无效的证据动作 ID");
    }
    const name = `${actionId}.result.json`;
    const bytes = load(name);
    const result = JSON.parse(bytes.toString("utf8"));
    if (result?.action_id !== actionId) throw new Error("局部精查证据回执与动作 ID 不匹配");
    files.push({ name, bytes });
    evidence.push({ actionId, tool: result.tool_name, status: result.status, file: name });

    const answer = summary.answer?.payload;
    if (answer?.type === "road_graph" && answer.graph_action_id === actionId) {
      const graphName = `${actionId}.road_graph.json`;
      if (
        result.status !== "success" ||
        result.tool_name !== "road_gap_edit" ||
        result.outputs?.graph_json !== graphName
      ) {
        throw new Error("道路图回执与文件不匹配");
      }
      const graph = load(graphName);
      const digest = createHash("sha256").update(graph).digest("hex");
      if (digest !== answer.sha256 || digest !== result.structured?.road_graph?.sha256) {
        throw new Error("道路图指纹与提交答案不匹配");
      }
      files.push({ name: graphName, bytes: graph });
    }

    if (!target || result.status !== "success") continue;
    const segSets = result.structured?.segmentation_sets;
    if (!Array.isArray(segSets)) continue;
    // Follow evidence_refs order so a later refinement segmentation supersedes an earlier one.
    for (const group of segSets) {
      if (!Array.isArray(group?.segments)) continue;
      const segment = group.segments.find(
        (candidate) =>
          candidate?.candidate_id === target &&
          candidate.area > 0 &&
          (!requireInterior || candidate.touches_source_boundary === false) &&
          candidate.rle,
      );
      if (!segment?.rle) continue;
      mask = {
        preview: maskPreview(segment.rle),
        actionId,
        sourceActionId: group.source_action_id,
        candidateId: target,
        bbox: segment.bbox_global,
        transform: group.transform,
      };
      break;
    }
  }

  if (summary.answer?.payload?.type === "road_graph" && !files.some((file) => file.name.endsWith(".road_graph.json"))) {
    throw new Error("缺少道路图证据");
  }
  return { summary, files, evidence, mask };
}

function getBranchEntries(ctx) {
  return ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
}

async function publishInspection(pi, ctx, sessionId, toolCallId) {
  if (!ctx.isProjectTrusted()) throw new Error("局部精查归档需要受信任的项目");
  if (sessionCollaborationMode(ctx.sessionManager) === "plan") throw new Error("请切回默认模式后归档");
  const run = readRun(ctx.cwd, sessionId);
  const link = getBranchEntries(ctx).findLast(
    (entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE && entry.data?.sessionId === sessionId,
  );
  const previous = link && readTask(ctx.cwd, link.data.taskId);
  if (previous?.legacy) throw new Error("旧版计划只允许读取，请在新会话归档");
  if (link && (!previous || previous.status !== "running" || activeTaskId(ctx) !== previous.taskId)) {
    throw new Error("原任务已结束或不在当前任务中，禁止覆盖历史证据");
  }
  const active = previous ?? ensureTask(pi, ctx, run.summary.task?.question || "主动局部精查");
  const dir = relative(ctx.cwd, join(getTaskDir(ctx.cwd, active.taskId), "active-inspection", sessionId));
  for (const file of run.files) writeProjectFile(ctx.cwd, join(dir, file.name), file.bytes);

  const { mask } = run;
  const manifestPath = join(dir, "evidence.json");
  const previewPath = mask && join(dir, "mask-preview.png");
  if (mask && previewPath) writeProjectFile(ctx.cwd, previewPath, mask.preview.bytes);
  writeProjectFile(
    ctx.cwd,
    manifestPath,
    JSON.stringify(
      {
        taskId: active.taskId,
        inspectionSessionId: sessionId,
        status: run.summary.status,
        coordinateFrame: "original image pixels, [x0, y0, x1, y1), left closed and right open",
        answer: run.summary.answer,
        cost: run.summary.cost,
        summary: "run_summary.json",
        trajectory: "trajectory.jsonl",
        evidence: run.evidence,
        mask: mask && {
          file: "mask-preview.png",
          actionId: mask.actionId,
          sourceActionId: mask.sourceActionId,
          candidateId: mask.candidateId,
          originalPixelBbox: mask.bbox,
          transform: mask.transform,
          sourceSize: [mask.preview.sourceWidth, mask.preview.sourceHeight],
          previewSize: [mask.preview.width, mask.preview.height],
          scale: [mask.preview.scaleX, mask.preview.scaleY],
        },
      },
      null,
      2,
    ) + "\n",
  );

  const producedBy = { tool: TOOL_NAME, toolCallId };
  const record = await upsertAssetAsync(ctx.cwd, {
    taskId: active.taskId,
    localPath: manifestPath,
    kind: "other",
    dataRole: "metadata",
    companions: run.files.map((file) => join(dir, file.name)),
    producedBy,
  });
  pi.appendEntry("rspi-asset", record);
  let previewAssetId;
  if (mask && previewPath) {
    const preview = await upsertAssetAsync(ctx.cwd, {
      taskId: active.taskId,
      localPath: previewPath,
      kind: "image",
      dataRole: "display_only",
      producedBy,
      spatial: { frame: "pixel", crs: null, width: mask.preview.width, height: mask.preview.height },
    });
    pi.appendEntry("rspi-asset", preview);
    previewAssetId = preview.assetId;
  }

  if (!previous) pi.appendEntry(ENTRY_TYPE, { sessionId, taskId: active.taskId });
  return {
    taskId: active.taskId,
    inspectionSessionId: sessionId,
    status: run.summary.status,
    evidenceAssetId: record.assetId,
    previewAssetId,
    manifestPath,
    cost: run.summary.cost,
    ...(typeof run.summary.task?.meta?.task_contract_sha256 === "string" &&
    run.summary.task.meta.task_contract_sha256.trim().length > 0 &&
    run.summary.status === "completed"
      ? { reportArgs: inspectionReport(run.summary, active.taskId, record.assetId, previewAssetId, run.evidence) }
      : {}),
  };
}

export function inspectionReport(summary, taskId, evidenceId, previewId, evidence = []) {
  const payload = summary.answer?.payload;
  let result;
  if (payload?.type === "boxes" && Array.isArray(payload.boxes)) result = "提交 " + payload.boxes.length + " 个检测框";
  else if (payload?.type === "count" && typeof payload.count === "number" && Number.isFinite(payload.count))
    result = "合并计数为 " + payload.count;
  else if (
    payload?.type === "box" &&
    Array.isArray(payload.bbox) &&
    payload.bbox.length === 4 &&
    payload.bbox.every((n) => typeof n === "number" && Number.isFinite(n))
  )
    result = "原图像素框为 [" + payload.bbox.join(", ") + "]";
  else result = "已归档局部精查结果";
  const methods = [
    ...new Set(
      (Array.isArray(evidence) ? evidence : [])
        .map((item) => (typeof item?.tool === "string" ? item.tool.trim() : ""))
        .filter(Boolean),
    ),
  ];
  return {
    taskId,
    title: "主动局部精查结果",
    summary: result,
    findings: [{ text: result, status: "observed", assets: [evidenceId] }],
    methods,
    limitations: ["协议校验只确认提交与证据相符，精度需要独立标注验证。"],
    views: previewId ? [previewId] : [],
  };
}

export default function publishInspectionEvidence(pi) {
  if (process.env.RSPI_SUBAGENT === "1") return;
  pi.registerTool({
    name: TOOL_NAME,
    label: "归档局部精查证据",
    description:
      "Publish a finished local inspection MCP receipt and referenced evidence in the active RSPi task. Returns registered asset IDs for report_write.",
    executionMode: "sequential",
    parameters: Type.Object({ session_id: Type.String({ pattern: SESSION_PATTERN }) }),
    async execute(toolCallId, { session_id: sessionId }, _signal, _update, ctx) {
      const details = await publishInspection(pi, ctx, sessionId, toolCallId);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
  pi.registerCommand("inspection-evidence", {
    description: "归档已结束的局部精查会话。用法 /inspection-evidence <session_id>。",
    async handler(args, ctx) {
      const sessionId = args.trim();
      if (!sessionId) {
        if (ctx.hasUI) ctx.ui.notify("用法：/inspection-evidence <session_id>", "warning");
        return;
      }
      try {
        const details = await publishInspection(pi, ctx, sessionId, randomUUID());
        if (ctx.hasUI) {
          const assets = [details.evidenceAssetId, details.previewAssetId].filter(Boolean).join("、");
          ctx.ui.notify(`局部精查 ${details.status} · 资产 ${assets} · ${details.manifestPath}`, "info");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (ctx.hasUI) ctx.ui.notify(`归档失败：${message}`, "warning");
        else throw error;
      }
    },
  });
}

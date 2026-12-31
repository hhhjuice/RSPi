import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { getTaskDir, upsertAssetAsync, writeProjectFile } from "../../packages/core/dist/index.js";
import { ensureTask } from "../../packages/core/dist/task-store.js";

function buildingTable(data, pending) {
  const names = ["未知", "完好", "部分损坏", "毁坏"];
  const order = new Map(data.queue.map((id, i) => [id, i + 1]));
  const frozen = new Set(data.frozen), blocked = new Set(data.blocked);
  const rows = [
    "# " + data.summary.scene_id + " 逐栋复核明细",
    "", "送审仅表示排队。待核查建筑不计入后续毁坏轮廓。", "",
    "|建筑|初判|复核后|状态|送审顺序|",
    "|---|---|---|---|---|",
  ];
  for (const r of data.rows) {
    const status = blocked.has(r.id) ? "边界无效" : frozen.has(r.id) ? "遮挡冻结"
      : pending.has(r.id) ? "待核查" : r.final !== r.initial ? "改判" : "保留";
    rows.push(["", r.id, names[r.initial], names[r.final], status, order.get(r.id) ?? "—", ""].join("|"));
  }
  return rows.join("\n") + "\n";
}

export async function publish(pi, ctx, toolCallId, data, totals, spatialResult) {
  const { token, ...summary } = data.summary;
  if (!summary.quality || typeof summary.quality !== "object" || Array.isArray(summary.quality)) {
    throw new Error("复核证据缺少质量摘要");
  }
  const { pending, destroyed } = totals;
  const { spatial, warning } = spatialResult;
  const tableContent = buildingTable(data, pending);
  const footprintsJson = JSON.stringify({
    type: "FeatureCollection", width: 1024, height: 1024,
    features: data.rows.map(r => ({
      type: "Feature", geometry: data.geometry[r.id],
      properties: { building_id: r.id, initial_grade: r.initial, final_grade: r.final,
        pending: pending.has(r.id), pixel_size_m: spatial?.pixel_size_m ?? null },
    })),
  });
  const evidenceJson = JSON.stringify({ ...data, summary, spatial, warning }, null, 2);
  const changed = data.rows.filter(r => r.initial !== r.final).length;
  const text = "共 " + summary.count + " 栋，改判 " + changed + " 栋，待核查 " + pending.size
    + " 栋，其中已排入人工队列 " + data.queue.length + " 栋。排除待核查项后，模型判为毁坏的有 " + destroyed + " 栋。";
  const limitations = ["送审未经过人工确认。判级准确率需独立标注验证。"];
  if (!summary.quality.alignment_confirmed) limitations.push("初始配准未确认，空间估算存在位置误差风险。");
  if (data.frozen.length) limitations.push("遮挡建筑沿用初判，视觉说明未单独用于改判。");
  if (warning) limitations.push(warning);
  if (spatial && !spatial.pixel_size_m) limitations.push("缺少影像比例尺，不能进行米制换算。");
  const queueText = data.queue.length ? "送审顺序为 " + data.queue.join(" → ") + "。" : "送审队列为空。";

  const { taskId } = ensureTask(pi, ctx, "建筑毁伤复核 " + summary.scene_id);
  const dir = relative(ctx.cwd, join(getTaskDir(ctx.cwd, taskId), "building-review", randomUUID()));
  const path = name => join(dir, name);
  const table = path("buildings.md"), vector = path("footprints.geojson"), evidence = path("evidence.json");
  writeProjectFile(ctx.cwd, table, tableContent);
  writeProjectFile(ctx.cwd, vector, footprintsJson);
  writeProjectFile(ctx.cwd, evidence, evidenceJson);
  const asset = await upsertAssetAsync(ctx.cwd, {
    taskId, kind: "other", dataRole: "metadata", localPath: evidence,
    companions: [table, vector], producedBy: { tool: "review_execute", toolCallId },
  });
  pi.appendEntry("rspi-asset", asset);

  const reportArgs = {
    taskId, title: summary.scene_id + " 建筑毁伤复核", summary: text,
    findings: [{ text: text + queueText, status: "inferred", assets: [asset.assetId] }],
    methods: ["逐栋初判、影像质量检查及预算内复核。使用 " + data.spent + "/" + data.budget + " 个预算单位。"],
    verification: "已核对输入、证据摘要、动作预算和送审顺序。逐栋明细见 " + table,
    limitations, views: [],
  };
  return {
    status: "review_archived", scene_id: summary.scene_id, taskId, evidenceAssetId: asset.assetId,
    ...(spatial && destroyed === 0 && pending.size < summary.count ? {
      emptyScope: "排除待核查项后，毁坏建筑集合为空。仅针对该集合周边的清障，交集面积、体积和车次均为 0，直接回答，无需再求交。此结论不涵盖其他道路。",
    } : {}),
    queue: data.queue, table, vector, evidence, spatial, warning, reportArgs,
  };
}

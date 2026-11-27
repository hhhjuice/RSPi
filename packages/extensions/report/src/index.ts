import { readFileSync } from "node:fs";
import { relative, join, dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAsset, getAssetFiles, getTransferUsage, listProjectAssets, resolveAssetFile, upsertAsset } from "@rspi/core";
import { getTaskDir, writeProjectFile } from "@rspi/core/paths";
import { currentPlan, ensureTask, readPlan, savePlan } from "@rspi/core/tasks";
import { mainUsage } from "./usage.js";
export { mainUsage };
import type { GeoAsset, Plan, SessionEntry } from "@rspi/protocol";
import { Type } from "typebox";

const evidence = Type.Unsafe<
  "observed" | "inferred" | "insufficient_evidence" | "not_observed" | "execution_failed"
>({
  type: "string",
  enum: ["observed", "inferred", "insufficient_evidence", "not_observed", "execution_failed"],
});
const text = Type.String({ minLength: 1 });
const list = Type.Array(text);
interface Report {
  taskId: string;
  path: string;
  summary: string;
  artifacts: string[];
  updatedAt?: string;
}

const terminalStatus = new Set<Plan["status"]>(["done", "failed", "cancelled"]);

function taskChangedInCurrentTurn(ctx: ExtensionContext, id: string): boolean {
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type === "message" && entry.message.role === "user") return false;
    if (entry.type === "custom" && entry.customType === "rspi-task") {
      if ((entry.data as { taskId?: string } | undefined)?.taskId === id) return true;
    }
  }
  return false;
}

function summaryFromBranch(ctx: ExtensionContext, id: string) {
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type === "custom" && entry.customType === "rspi-report") {
      const data = entry.data as Report | undefined;
      if (data?.taskId === id) return { ...data, updatedAt: data.updatedAt ?? entry.timestamp };
    }
  }
}

interface SavedManifest {
  taskId: string;
  report?: Report;
  metrics?: { tokens?: number; models?: string[] };
}

function readManifest(cwd: string, path: string, taskId: string): SavedManifest | undefined {
  try {
    const saved = JSON.parse(readFileSync(resolveAssetFile(cwd, path), "utf8")) as SavedManifest | null;
    if (saved?.taskId === taskId) return saved;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function exportManifest(
  cwd: string,
  plan: Plan,
  report?: Report,
  entries: SessionEntry[] = [],
  { freshReport = false, preserveUsage = false } = {},
) {
  const path = relative(cwd, join(getTaskDir(cwd, plan.taskId), "manifest.json"));
  const saved = readManifest(cwd, path, plan.taskId);
  const previous = saved?.report;
  const latestReport = !freshReport && previous && (!report || (previous.updatedAt ?? "") >= (report.updatedAt ?? ""))
    ? previous
    : report;
  const priorUsage = preserveUsage ? saved?.metrics : undefined;
  const parent = mainUsage(entries, plan.taskId);
  const childTokens = plan.steps
    .filter((s) => s.executor !== "main")
    .reduce((sum, s) => sum + (s.metrics?.tokens ?? 0), 0);
  const owned = listProjectAssets(cwd, plan.taskId);
  const assets = new Map(owned.map((a) => [a.assetId, a]));
  const refs = [
    ...plan.inputs,
    ...plan.steps.flatMap((s) => [...(s.inputs ?? []), ...(s.result?.assets ?? [])]),
  ];
  for (const id of new Set(refs)) {
    const asset = !assets.has(id) && getAsset(cwd, id);
    if (asset) assets.set(id, asset);
  }
  const metrics = plan.steps.flatMap((s) => (s.metrics ? [s.metrics] : []));
  const starts = metrics.flatMap((m) => (m.startedAt ? [m.startedAt] : [])).sort();
  const ends = metrics.flatMap((m) => (m.endedAt ? [m.endedAt] : [])).sort();
  const totalTokens = parent.retiredChildTokens + (parent.models.length
    ? parent.tokens + childTokens
    : metrics.reduce((n, m) => n + (m.tokens ?? 0), 0));
  const manifest = {
    taskId: plan.taskId,
    goal: plan.goal,
    status: plan.status,
    report: latestReport,
    assets: [...assets.values()].map((asset) => {
      const files = getAssetFiles(cwd, asset.assetId);
      return { ...asset, sha256: files[0]?.sha256, files };
    }),
    metrics: {
      startedAt: starts[0],
      endedAt: ends.at(-1),
      models: Array.isArray(priorUsage?.models)
        ? priorUsage.models
        : [...new Set([...parent.models, ...parent.retiredChildModels, ...metrics.flatMap((m) => (m.model ? [m.model] : []))])],
      tokens: typeof priorUsage?.tokens === "number" ? priorUsage.tokens : totalTokens,
      ...getTransferUsage(cwd, plan.taskId),
    },
  };
  writeProjectFile(cwd, path, JSON.stringify(manifest, null, 2));
  return path;
}

function tableText(value: string) {
  return value.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
}
function imageLink(cwd: string, reportPath: string, asset: GeoAsset) {
  const path = relative(dirname(resolve(cwd, reportPath)), resolve(cwd, asset.localPath!));
  return "![" + asset.assetId + "](" + path.split("/").map(encodeURIComponent).join("/") + ")";
}

export default function reportExtension(pi: ExtensionAPI) {
  const child = process.env.RSPI_SUBAGENT === "1";
  pi.registerTool({
    name: "report_write",
    label: "写入报告",
    description: "Write a Markdown report with evidence asset IDs, verification and limitations. Specify taskId when revising a report for a completed task from an earlier user turn.",
    executionMode: "sequential",
    parameters: Type.Object({
      taskId: Type.Optional(text),
      title: text,
      summary: text,
      findings: Type.Array(Type.Object({ text, status: evidence, assets: list }), { minItems: 1 }),
      methods: list,
      limitations: list,
      verification: Type.Optional(text),
      views: Type.Optional(list),
    }),
    async execute(toolCallId, args, _sig, _update, ctx) {
      const cited = [...new Set([...args.findings.flatMap((f) => f.assets), ...(args.views ?? [])])];
      for (const id of cited) if (!getAsset(ctx.cwd, id)) throw new Error("未登记的证据资产 " + id);
      const images = (args.views ?? []).map((id) => {
        const asset = getAsset(ctx.cwd, id)!;
        if (!asset.localPath || asset.dataRole !== "display_only")
          throw new Error("嵌入图像需要 display_only 视图资产");
        return asset;
      });
      const current = currentPlan(ctx);
      if (child && args.taskId && args.taskId !== current?.taskId)
        throw new Error("子会话只能为获派的任务写报告");
      let plan = current;
      if (args.taskId) {
        if (args.taskId !== current?.taskId) plan = readPlan(ctx.cwd, args.taskId);
      } else if (!current || (!child && terminalStatus.has(current.status) && !taskChangedInCurrentTurn(ctx, current.taskId))) {
        plan = ensureTask(pi, ctx, args.title);
      }
      if (!plan) throw new Error("找不到任务 " + args.taskId);
      if (plan.status === "draft" || plan.status === "cancelled") throw new Error("请先确认报告对应的计划");
      const preserveUsage = terminalStatus.has(plan.status) && !taskChangedInCurrentTurn(ctx, plan.taskId);
      const dir = child ? process.env.RSPI_STEP_DIR : getTaskDir(ctx.cwd, plan.taskId);
      if (!dir) throw new Error("缺少步骤目录");
      const path = relative(ctx.cwd, join(dir, "report.md"));
      const markdown = [
        "# " + args.title,
        "",
        args.summary,
        "",
        "## 结论",
        "",
        "| 结论 | 证据状态 | 资产 |",
        "| --- | --- | --- |",
        ...args.findings.map(
          (f) => "| " + [tableText(f.text), f.status, f.assets.join(", ") || "—"].join(" | ") + " |",
        ),
        "",
        "## 方法与工具",
        "",
        ...args.methods.map((s) => "- " + s),
        "",
        "## 核验",
        "",
        args.verification ?? "未提供核验说明",
        ...images.map((a) => imageLink(ctx.cwd, path, a)),
        "",
        "## 局限",
        "",
        ...args.limitations.map((s) => "- " + s),
        "",
      ].join("\n");
      writeProjectFile(ctx.cwd, path, markdown);
      const asset = upsertAsset(ctx.cwd, {
        taskId: plan.taskId,
        localPath: path,
        kind: "report",
        dataRole: "metadata",
        producedBy: { tool: "report_write", toolCallId, stepId: process.env.RSPI_STEP_ID },
      });
      pi.appendEntry("rspi-asset", asset);
      if (
        plan.implicit &&
        plan.status === "running" &&
        plan.steps.length === 1 &&
        plan.steps[0].executor === "main" &&
        (!args.taskId || plan.taskId === current?.taskId) &&
        !child
      ) {
        plan.status = "done";
        const step = plan.steps[0];
        step.status = "done";
        step.metrics = { ...step.metrics, endedAt: new Date().toISOString() };
        step.result = { summary: args.summary, assets: [...new Set([...cited, asset.assetId])] };
        savePlan(pi, ctx, plan);
      }
      const artifacts = listProjectAssets(ctx.cwd, plan.taskId).flatMap((a) =>
        a.localPath ? [a.localPath] : [],
      );
      const report: Report = { taskId: plan.taskId, path, summary: args.summary, artifacts, updatedAt: new Date().toISOString() };
      if (!child) exportManifest(ctx.cwd, plan, report, ctx.sessionManager.getBranch(), { freshReport: true, preserveUsage });
      pi.appendEntry("rspi-report", report);
      return { content: [{ type: "text", text: path + " · " + args.summary }], details: report };
    },
  });
  if (child) return;
  pi.registerCommand("export", {
    description: "导出任务资产与用量清单",
    handler: async (_args, ctx) => {
      const plan = currentPlan(ctx);
      if (plan)
        ctx.ui.notify(
          exportManifest(ctx.cwd, plan, summaryFromBranch(ctx, plan.taskId), ctx.sessionManager.getBranch(), {
            preserveUsage: terminalStatus.has(plan.status) && !taskChangedInCurrentTurn(ctx, plan.taskId),
          }),
          "info",
        );
      else ctx.ui.notify("没有活动任务", "info");
    },
  });
  const completedThisRun = new Set<string>();
  pi.on("session_start", () => { completedThisRun.clear(); });
  pi.on("tool_result", (event, ctx) => {
    if (!["plan_create", "plan_update", "report_write", "dispatch"].includes(event.toolName)) return;
    const reportedTaskId = (event.details as Partial<Report> | undefined)?.taskId;
    const plan = event.toolName === "report_write"
      ? (!event.isError && typeof reportedTaskId === "string" ? readPlan(ctx.cwd, reportedTaskId) : undefined)
      : currentPlan(ctx);
    if (plan && terminalStatus.has(plan.status) && taskChangedInCurrentTurn(ctx, plan.taskId)) {
      completedThisRun.add(plan.taskId);
      exportManifest(ctx.cwd, plan, summaryFromBranch(ctx, plan.taskId), ctx.sessionManager.getBranch());
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    const plan = currentPlan(ctx);
    const branch = ctx.sessionManager.getBranch();
    if (plan && (!terminalStatus.has(plan.status) || taskChangedInCurrentTurn(ctx, plan.taskId) || completedThisRun.has(plan.taskId))) {
      const usage = mainUsage(branch, plan.taskId);
      let changed = false;
      for (const step of plan.steps) {
        const measured = step.status !== "pending" && step.executor === "main" && usage.steps.get(step.id);
        if (measured && (step.metrics?.tokens !== measured.tokens || step.metrics?.model !== measured.model)) {
          step.metrics = { ...step.metrics, ...measured };
          changed = true;
        }
      }
      if (changed) savePlan(pi, ctx, plan);
      if (plan.implicit && terminalStatus.has(plan.status)) completedThisRun.add(plan.taskId);
    }
    const finished = [...completedThisRun];
    completedThisRun.clear();
    for (const id of finished) {
      const completed = plan?.taskId === id ? plan : readPlan(ctx.cwd, id);
      if (completed && terminalStatus.has(completed.status)) {
        exportManifest(ctx.cwd, completed, summaryFromBranch(ctx, id), branch);
      }
    }
  });
}

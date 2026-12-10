import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findLastCustomEntry, getAsset, getAssetFiles, listAssetsWithFiles, listProjectAssets, resolveAssetFile, stringEnum, upsertAssetAsync } from "@rspi/core";
import { getTaskDir, writeProjectFile } from "@rspi/core/paths";
import { currentPlan, ensureTask, readPlan, savePlan } from "@rspi/core/tasks";
import type { GeoAsset, Plan, SessionEntry } from "@rspi/protocol";
import { Type } from "typebox";
import { mainUsage } from "./usage.js";
export { mainUsage };

const evidence = stringEnum(["observed", "inferred", "insufficient_evidence", "not_observed", "execution_failed"] as const);
const text = Type.String({ minLength: 1 }), list = Type.Array(text), TERMINAL = new Set<Plan["status"]>(["done", "failed", "cancelled"]);
interface Report { taskId: string; path: string; summary: string; artifacts: string[]; updatedAt?: string; }
interface SavedManifest { taskId: string; report?: Report; metrics?: { tokens?: number; models?: string[] }; }

function taskChangedInTurn(ctx: ExtensionContext, id: string): boolean {
  const b = ctx.sessionManager.getBranch();
  for (let i = b.length - 1; i >= 0; i--) {
    const e = b[i]; if (e.type === "message" && e.message.role === "user") return false;
    if (e.type === "custom" && e.customType === "rspi-task" && (e.data as { taskId?: string } | undefined)?.taskId === id) return true;
  }
  return false;
}
const branchReport = (ctx: ExtensionContext, id: string) => { const h = findLastCustomEntry<Report>(ctx.sessionManager.getBranch(), "rspi-report", (d) => d?.taskId === id); return h ? { ...h.data, updatedAt: h.data.updatedAt ?? h.entry.timestamp } : undefined; };
function readManifest(cwd: string, path: string, taskId: string): SavedManifest | undefined {
  try { const s = JSON.parse(readFileSync(resolveAssetFile(cwd, path), "utf8")) as SavedManifest | null; if (s?.taskId === taskId) return s; }
  catch (e) { if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}

export function exportManifest(cwd: string, plan: Plan, report?: Report, entries: SessionEntry[] = [], { freshReport = false, preserveUsage = false } = {}) {
  const path = relative(cwd, join(getTaskDir(cwd, plan.taskId), "manifest.json")), saved = readManifest(cwd, path, plan.taskId), prev = saved?.report;
  const latestReport = !freshReport && prev && (!report || (prev.updatedAt ?? "") >= (report.updatedAt ?? "")) ? prev : report;
  const prior = preserveUsage ? saved?.metrics : undefined, parent = mainUsage(entries, plan.taskId);
  const childTok = plan.steps.filter((s) => s.executor !== "main").reduce((n, s) => n + (s.metrics?.tokens ?? 0), 0);
  const refs = [...new Set([...plan.inputs, ...plan.steps.flatMap((s) => [...(s.inputs ?? []), ...(s.result?.assets ?? [])])])];
  const byId = new Map(listAssetsWithFiles(cwd, refs, plan.taskId).map((a) => [a.assetId, a]));
  for (const ref of refs) {
    if (byId.has(ref)) continue;
    const asset = getAsset(cwd, ref);
    if (!asset || byId.has(asset.assetId)) continue;
    const files = getAssetFiles(cwd, asset.assetId);
    byId.set(asset.assetId, { ...asset, sha256: files[0]?.sha256, files });
  }
  const assets = [...byId.values()], metrics = plan.steps.flatMap((s) => (s.metrics ? [s.metrics] : []));
  const starts = metrics.flatMap((m) => (m.startedAt ? [m.startedAt] : [])).sort(), ends = metrics.flatMap((m) => (m.endedAt ? [m.endedAt] : [])).sort();
  const totalTok = parent.retiredChildTokens + (parent.models.length ? parent.tokens + childTok : metrics.reduce((n, m) => n + (m.tokens ?? 0), 0));
  writeProjectFile(cwd, path, JSON.stringify({
    taskId: plan.taskId, goal: plan.goal, status: plan.status, report: latestReport, assets,
    metrics: { startedAt: starts[0], endedAt: ends.at(-1), models: Array.isArray(prior?.models) ? prior.models : [...new Set([...parent.models, ...parent.retiredChildModels, ...metrics.flatMap((m) => (m.model ? [m.model] : []))])], tokens: typeof prior?.tokens === "number" ? prior.tokens : totalTok },
  }, null, 2));
  return path;
}

const esc = (v: string) => v.replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
const imgLink = (cwd: string, rp: string, a: GeoAsset) => `![${a.assetId}](${relative(dirname(resolve(cwd, rp)), resolve(cwd, a.localPath!)).split("/").map(encodeURIComponent).join("/")})`;

export default function reportExtension(pi: ExtensionAPI) {
  const child = process.env.RSPI_SUBAGENT === "1";
  pi.registerTool({ name: "report_write", label: "写入报告", executionMode: "sequential", description: "Write a Markdown report with evidence asset IDs, verification and limitations. Specify taskId when revising a report for a completed task from an earlier user turn.",
    parameters: Type.Object({ taskId: Type.Optional(text), title: text, summary: text, findings: Type.Array(Type.Object({ text, status: evidence, assets: list }), { minItems: 1 }), methods: list, limitations: list, verification: Type.Optional(text), views: Type.Optional(list) }),
    async execute(toolCallId, args, _s, _u, ctx) {
      const cited = [...new Set([...args.findings.flatMap((f) => f.assets), ...(args.views ?? [])])], byId = new Map(cited.map((id) => [id, getAsset(ctx.cwd, id)]));
      for (const [id, a] of byId) if (!a) throw new Error("未登记的证据资产 " + id);
      const images = (args.views ?? []).map((id) => { const a = byId.get(id)!; if (!a.localPath || a.dataRole !== "display_only") throw new Error("嵌入图像需要 display_only 视图资产"); return a; });
      const cur = currentPlan(ctx); if (child && args.taskId && args.taskId !== cur?.taskId) throw new Error("子会话只能为获派的任务写报告");
      const plan = args.taskId ? (args.taskId === cur?.taskId ? cur : readPlan(ctx.cwd, args.taskId)) : (!cur || (!child && TERMINAL.has(cur.status) && !taskChangedInTurn(ctx, cur.taskId))) ? ensureTask(pi, ctx, args.title) : cur;
      if (!plan) throw new Error("找不到任务 " + args.taskId);
      if (plan.status === "draft" || plan.status === "cancelled") throw new Error("请先确认报告对应的计划");
      const preserveUsage = TERMINAL.has(plan.status) && !taskChangedInTurn(ctx, plan.taskId), dir = child ? process.env.RSPI_STEP_DIR : getTaskDir(ctx.cwd, plan.taskId);
      if (!dir) throw new Error("缺少步骤目录");
      const path = relative(ctx.cwd, join(dir, "report.md"));
      writeProjectFile(ctx.cwd, path, [`# ${args.title}`, "", args.summary, "", "## 结论", "", "| 结论 | 证据状态 | 资产 |", "| --- | --- | --- |", ...args.findings.map((f) => `| ${esc(f.text)} | ${f.status} | ${f.assets.join(", ") || "—"} |`), "", "## 方法与工具", "", ...args.methods.map((s) => "- " + s), "", "## 核验", "", args.verification ?? "未提供核验说明", ...images.map((a) => imgLink(ctx.cwd, path, a)), "", "## 局限", "", ...args.limitations.map((s) => "- " + s), ""].join("\n"));
      const asset = await upsertAssetAsync(ctx.cwd, { taskId: plan.taskId, localPath: path, kind: "report", dataRole: "metadata", producedBy: { tool: "report_write", toolCallId, stepId: process.env.RSPI_STEP_ID } });
      pi.appendEntry("rspi-asset", asset);
      if (plan.implicit && plan.status === "running" && plan.steps.length === 1 && plan.steps[0].executor === "main" && (!args.taskId || plan.taskId === cur?.taskId) && !child) {
        plan.status = "done"; const s = plan.steps[0]; s.status = "done"; s.metrics = { ...s.metrics, endedAt: new Date().toISOString() };
        s.result = { summary: args.summary, assets: [...new Set([...cited, asset.assetId])] }; savePlan(pi, ctx, plan);
      }
      const report: Report = { taskId: plan.taskId, path, summary: args.summary, artifacts: listProjectAssets(ctx.cwd, plan.taskId).flatMap((a) => (a.localPath ? [a.localPath] : [])), updatedAt: new Date().toISOString() };
      if (!child) exportManifest(ctx.cwd, plan, report, ctx.sessionManager.getBranch(), { freshReport: true, preserveUsage });
      pi.appendEntry("rspi-report", report);
      return { content: [{ type: "text", text: `${path} · ${args.summary}` }], details: report };
    } });
  if (child) return;
  const completed = new Set<string>();
  pi.on("session_start", () => completed.clear());
  pi.on("tool_result", (ev, ctx) => {
    if (!["plan_create", "plan_update", "report_write", "dispatch"].includes(ev.toolName)) return;
    const tid = (ev.details as Partial<Report> | undefined)?.taskId, plan = ev.toolName === "report_write" ? (!ev.isError && typeof tid === "string" ? readPlan(ctx.cwd, tid) : undefined) : currentPlan(ctx);
    if (plan && TERMINAL.has(plan.status) && taskChangedInTurn(ctx, plan.taskId)) { completed.add(plan.taskId); exportManifest(ctx.cwd, plan, branchReport(ctx, plan.taskId), ctx.sessionManager.getBranch()); }
  });
  pi.on("agent_settled", (_e, ctx) => {
    const plan = currentPlan(ctx), branch = ctx.sessionManager.getBranch();
    if (plan && (!TERMINAL.has(plan.status) || taskChangedInTurn(ctx, plan.taskId) || completed.has(plan.taskId))) {
      const usage = mainUsage(branch, plan.taskId); let changed = false;
      for (const s of plan.steps) { const m = s.status !== "pending" && s.executor === "main" && usage.steps.get(s.id); if (m && (s.metrics?.tokens !== m.tokens || s.metrics?.model !== m.model)) { s.metrics = { ...s.metrics, ...m }; changed = true; } }
      if (changed) savePlan(pi, ctx, plan);
      if (plan.implicit && TERMINAL.has(plan.status)) completed.add(plan.taskId);
    }
    for (const id of [...completed]) { completed.delete(id); const done = plan?.taskId === id ? plan : readPlan(ctx.cwd, id); if (done && TERMINAL.has(done.status)) exportManifest(ctx.cwd, done, branchReport(ctx, id), branch); }
  });
}

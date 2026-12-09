import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { depsSatisfied, getAsset, listProjectAssets, sessionPlanningReadOnly, setSessionPlanningReadOnly, stringEnum, toolJson } from "@rspi/core";
import { currentPlan, savePlan, taskId } from "@rspi/core/tasks";
import type { Plan, PlanStep } from "@rspi/protocol";
import { Type } from "typebox";

const text = Type.String({ minLength: 1 }), ids = Type.Array(text, { uniqueItems: true });
const stepSchema = Type.Object({ id: Type.String({ pattern: "^[a-zA-Z0-9_-]+$" }), title: text, executor: text, dependsOn: ids, inputs: Type.Optional(ids), tools: Type.Optional(ids) });
const stepStatus = stringEnum(["pending", "running", "done", "failed", "skipped"] as const);
const resultSchema = Type.Object({ summary: text, assets: ids, verified: Type.Optional(Type.Boolean()) });
const sameL = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameS = (a: string[], b: string[]) => a.length === b.length && a.every((v) => b.includes(v));
const clean = (s: string, max = 160) => s.replace(/\s+/g, " ").trim().slice(0, max);
const matchesRev = (rev: Plan["revisions"][number], args: { reason?: string }) => { if (rev.reason !== args.reason) return false; try { return isDeepStrictEqual(JSON.parse(rev.diff), args); } catch { return false; } };

function checkPlan(ctx: ExtensionToolContext, plan: Plan) {
  const byId = new Map(plan.steps.map((s) => [s.id, s])), vis = new Set<string>(), done = new Set<string>();
  if (!plan.steps.length || byId.size !== plan.steps.length) throw new Error("计划需要步骤且 ID 必须唯一");
  const walk = (id: string) => { if (done.has(id)) return; const s = byId.get(id); if (!s) throw new Error("未知依赖步骤 " + id); if (vis.has(id)) throw new Error("计划依赖包含循环"); vis.add(id); s.dependsOn.forEach(walk); vis.delete(id); done.add(id); };
  plan.steps.forEach((s) => walk(s.id));
  for (const id of new Set([...plan.inputs, ...plan.steps.flatMap((s) => s.inputs ?? [])])) if (!getAsset(ctx.cwd, id)?.spatial) throw new Error("请先使用 geo_inspect 勘查输入资产 " + id);
}

function restoreStepProgress(plan: Plan, steps: PlanStep[]) {
  const prior = new Map(plan.steps.map((s) => [s.id, s])), next = new Map(steps.map((s) => [s.id, s])), memo = new Map<string, boolean>();
  const ok = (id: string): boolean => {
    const hit = memo.get(id); if (hit !== undefined) return hit;
    const p = prior.get(id), c = next.get(id)!;
    const same = !!p && p.title === c.title && p.executor === c.executor && sameL(p.inputs ?? plan.inputs, c.inputs ?? plan.inputs) && sameS(p.tools ?? [], c.tools ?? []) && sameS(p.dependsOn, c.dependsOn) && c.dependsOn.every(ok);
    memo.set(id, same); return same;
  };
  return steps.map((s) => { if (!ok(s.id)) return s; const { status, result, metrics } = prior.get(s.id)!; return { ...s, status, result, metrics }; });
}

export default function planExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (ev, ctx) => {
    const p = currentPlan(ctx);
    if (p) ev.systemPromptOptions.sections.rspi_task = [`${p.taskId} ${p.status} · ${clean(p.goal, 240)}`, `outputs/${p.taskId}`, ...p.steps.slice(0, 32).map((s) => `${s.id} ${s.status} ${clean(s.title)}`)].join("\n");
  });
  if (process.env.RSPI_SUBAGENT === "1") return;

  async function requestApproval(plan: Plan, ctx: ExtensionToolContext, signal?: AbortSignal) {
    const ch = ctx.hasUI ? await ctx.ui.select("执行计划 " + plan.taskId, ["执行", "修改", "取消"], { signal }) : plan.steps.length === 1 ? "执行" : "修改";
    if (ch !== "执行") { if (ch !== "修改") plan.status = "cancelled"; return savePlan(pi, ctx, plan); }
    if (sessionPlanningReadOnly(ctx.sessionManager)) ctx.ui.setStatus("rspi-plan-mode", undefined);
    setSessionPlanningReadOnly(ctx.sessionManager, false);
    plan.status = plan.steps.every((s) => s.status === "done" || s.status === "skipped") ? "done" : "approved";
    return savePlan(pi, ctx, plan);
  }

  pi.on("session_start", (_, ctx) => setSessionPlanningReadOnly(ctx.sessionManager, false));
  pi.on("agent_settled", (ev, ctx) => {
    const plan = currentPlan(ctx); if (!plan?.implicit || plan.status !== "running" || plan.steps.length !== 1 || plan.steps[0].executor !== "main") return;
    const branch = ctx.sessionManager.getBranch(), fin = branch.findLast((e) => e.type === "message" && e.message.role === "assistant");
    const msg = fin?.type === "message" && fin.message.role === "assistant" ? fin.message : undefined, step = plan.steps[0];
    step.status = ev.aborted || msg?.stopReason === "error" ? "failed" : "done"; plan.status = ev.aborted ? "cancelled" : step.status;
    let tokens = 0, model: string | undefined;
    for (let i = branch.length - 1; i >= 0; i--) { const e = branch[i]; if (e.type === "message" && e.message.role === "user") break; if (e.type === "message" && e.message.role === "assistant" && e.message.usage) { tokens += e.message.usage.totalTokens; model ??= `${e.message.provider}/${e.message.model}`; } }
    step.metrics = { ...step.metrics, ...(model ? { model, tokens } : {}), endedAt: new Date().toISOString() };
    step.result = { summary: msg?.content.filter((c) => c.type === "text").map((c) => c.text).join(" ").slice(0, 2000) || plan.goal, assets: listProjectAssets(ctx.cwd, plan.taskId).map((a) => a.assetId) };
    savePlan(pi, ctx, plan);
  });

  pi.registerCommand("plan", { description: "切换只读规划模式，或附带任务内容直接开始只读规划", handler: async (args, ctx) => {
    const trimmed = args.trim(), norm = trimmed.toLowerCase(), prev = sessionPlanningReadOnly(ctx.sessionManager);
    const next = !trimmed ? !prev : norm === "off" ? false : true;
    setSessionPlanningReadOnly(ctx.sessionManager, next); ctx.ui.setStatus("rspi-plan-mode", next ? "只读规划" : undefined);
    if (prev !== next || !trimmed) ctx.ui.notify(next ? "已进入只读规划" : "已退出只读规划", "info");
    if (trimmed && norm !== "on" && norm !== "off") pi.sendUserMessage(trimmed, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
  } });

  pi.registerTool({ name: "plan_create", label: "创建计划", description: "Plan inspected inputs and request approval before execution.", parameters: Type.Object({ goal: text, inputs: ids, steps: Type.Array(stepSchema, { minItems: 1 }) }), executionMode: "sequential",
    async execute(_id, args, signal, _u, ctx) {
      const prev = currentPlan(ctx), active = prev && !["done", "failed", "cancelled"].includes(prev.status);
      if (active && !prev.implicit) throw new Error("已有活动计划，请用 plan_update 修订或取消");
      const plan: Plan = { ...args, taskId: active ? prev.taskId : taskId(), status: "draft", steps: args.steps.map((s) => ({ ...s, status: "pending" })), revisions: [] };
      checkPlan(ctx, plan); savePlan(pi, ctx, plan); return toolJson(await requestApproval(plan, ctx, signal));
    } });

  pi.registerTool({ name: "plan_ready", label: "就绪步骤", description: "List pending steps whose dependencies have finished.", parameters: Type.Object({}),
    async execute(_id, _a, _s, _u, ctx) { const p = currentPlan(ctx); return toolJson({ taskId: p?.taskId, steps: p && (p.status === "approved" || p.status === "running") ? p.steps.filter((s) => s.status === "pending" && depsSatisfied(p, s)) : [] }); } });

  pi.registerTool({ name: "plan_update", label: "更新计划", description: "Revise plan steps or record progress, evidence, and reasons.", executionMode: "sequential",
    parameters: Type.Object({ stepId: Type.Optional(text), status: Type.Optional(stepStatus), result: Type.Optional(resultSchema), cancel: Type.Optional(Type.Boolean()), steps: Type.Optional(Type.Array(stepSchema, { minItems: 1 })), reason: Type.Optional(text), approve: Type.Optional(Type.Boolean()) }),
    async execute(_id, args, signal, _u, ctx) {
      const plan = currentPlan(ctx); if (!plan || plan.status === "failed" || plan.status === "cancelled") throw new Error("没有可更新的活动计划");
      if (plan.status === "done") {
        const t = plan.steps.find((s) => s.id === args.stepId);
        if (t?.status !== "done" || args.cancel || args.steps || args.approve || (args.status !== undefined && args.status !== t.status) || (args.result !== undefined && !isDeepStrictEqual(args.result, t.result)) || (args.reason !== undefined && !plan.revisions.some((r) => matchesRev(r, args)))) throw new Error("计划已完成，不能修改步骤或结果");
        return toolJson(plan);
      }
      if (args.cancel) { plan.status = "cancelled"; plan.revisions.push({ at: new Date().toISOString(), reason: args.reason ?? "取消任务", diff: "cancelled" }); return toolJson(savePlan(pi, ctx, plan)); }
      if (args.steps) {
        if (!args.reason) throw new Error("修改步骤需要说明原因");
        if (plan.steps.some((s) => s.status === "running")) throw new Error("请先结束运行中的步骤，再修订计划结构");
        const steps = args.steps.map((s): PlanStep => ({ ...s, status: "pending" }));
        checkPlan(ctx, { ...plan, steps }); plan.steps = restoreStepProgress(plan, steps); plan.status = "draft";
      } else if (args.stepId) {
        if (plan.status === "draft") throw new Error("请先确认计划");
        const step = plan.steps.find((s) => s.id === args.stepId); if (!step) throw new Error("未知步骤 " + args.stepId);
        if ((args.status === "running" || args.status === "done") && !depsSatisfied(plan, step)) throw new Error("步骤依赖尚未完成");
        for (const id of args.result?.assets ?? []) if (!getAsset(ctx.cwd, id)) throw new Error("未知结果资产 " + id);
        if (args.status) step.status = args.status; if (args.result) step.result = args.result;
        const now = new Date().toISOString(); step.metrics ??= {};
        if (step.status === "running" || step.status === "done") step.metrics.startedAt ??= now;
        if (["done", "failed", "skipped"].includes(step.status)) step.metrics.endedAt = now;
        plan.status = step.status === "failed" ? "failed" : plan.steps.every((s) => s.status === "done" || s.status === "skipped") ? "done" : "running";
      }
      plan.revisions.push({ at: new Date().toISOString(), reason: args.reason ?? "更新步骤进度", diff: JSON.stringify(args) });
      savePlan(pi, ctx, plan);
      if (plan.status === "draft" && (args.approve || args.steps)) await requestApproval(plan, ctx, signal);
      return toolJson(plan);
    } });
}

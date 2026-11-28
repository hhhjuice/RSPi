import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { getAsset, listProjectAssets, sessionPlanningReadOnly, setSessionPlanningReadOnly } from "@rspi/core";
import { currentPlan, savePlan, taskId } from "@rspi/core/tasks";
import type { Plan, PlanStep } from "@rspi/protocol";
import { Type } from "typebox";

const text = Type.String({ minLength: 1 });
const ids = Type.Array(text, { uniqueItems: true });
const stepSchema = Type.Object({
  id: Type.String({ pattern: "^[a-zA-Z0-9_-]+$" }),
  title: text,
  executor: text,
  dependsOn: ids,
  server: Type.Optional(text),
  inputs: Type.Optional(ids),
  tools: Type.Optional(ids),
});
const stepStatus = Type.Unsafe<PlanStep["status"]>({
  type: "string",
  enum: ["pending", "running", "done", "failed", "skipped"],
});
const resultSchema = Type.Object({ summary: text, assets: ids, verified: Type.Optional(Type.Boolean()) });

function matchesRevision(revision: Plan["revisions"][number], args: { reason?: string }) {
  if (revision.reason !== args.reason) return false;
  try {
    return isDeepStrictEqual(JSON.parse(revision.diff), args);
  } catch {
    // Some revisions store a description instead of tool arguments.
    return false;
  }
}

function checkPlan(ctx: ExtensionToolContext, plan: Plan) {
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
  if (!plan.steps.length || byId.size !== plan.steps.length) throw new Error("计划需要步骤且 ID 必须唯一");
  const visiting = new Set<string>(),
    visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    const step = byId.get(id);
    if (!step) throw new Error("未知依赖步骤 " + id);
    if (visiting.has(id)) throw new Error("计划依赖包含循环");
    visiting.add(id);
    step.dependsOn.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  for (const step of plan.steps) visit(step.id);
  for (const id of new Set([...plan.inputs, ...plan.steps.flatMap((s) => s.inputs ?? [])])) {
    const asset = getAsset(ctx.cwd, id);
    if (!asset?.spatial) throw new Error("请先使用 geo_inspect 勘查输入资产 " + id);
  }
}

function satisfied(plan: Plan, step: PlanStep) {
  return step.dependsOn.every((id) =>
    plan.steps.some((s) => s.id === id && (s.status === "done" || s.status === "skipped")),
  );
}

function restoreStepProgress(plan: Plan, steps: PlanStep[]) {
  const prior = new Map(plan.steps.map((step) => [step.id, step]));
  const next = new Map(steps.map((step) => [step.id, step]));
  const reusable = new Map<string, boolean>();
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);
  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((item) => b.includes(item));

  // The replacement DAG has already been validated. Cache each dependency's result.
  function canReuse(id: string): boolean {
    const cached = reusable.get(id);
    if (cached !== undefined) return cached;
    const previous = prior.get(id);
    const step = next.get(id)!;
    const unchanged = previous !== undefined &&
      previous.title === step.title && previous.executor === step.executor && previous.server === step.server &&
      sameList(previous.inputs ?? plan.inputs, step.inputs ?? plan.inputs) &&
      sameSet(previous.tools ?? [], step.tools ?? []) && sameSet(previous.dependsOn, step.dependsOn) &&
      step.dependsOn.every(canReuse);
    reusable.set(id, unchanged);
    return unchanged;
  }

  return steps.map((step) => {
    if (!canReuse(step.id)) return step;
    const { status, result, metrics } = prior.get(step.id)!;
    return { ...step, status, result, metrics };
  });
}

async function approve(
  pi: ExtensionAPI,
  plan: Plan,
  ctx: ExtensionToolContext,
  exitPlanning: () => void,
  signal?: AbortSignal,
) {
  const choice = ctx.hasUI
    ? await ctx.ui.select("执行计划 " + plan.taskId, ["执行", "修改", "取消"], { signal })
    : plan.steps.length === 1
      ? "执行"
      : "修改";
  if (choice !== "执行") {
    if (choice !== "修改") plan.status = "cancelled";
    return savePlan(pi, ctx, plan);
  }
  exitPlanning();
  const pending = plan.steps.filter((s) => s.status === "pending");
  for (const server of new Set(pending.map((s) => s.server).filter((s): s is string => !!s))) {
    const assets = [
      ...new Set(pending.filter((s) => s.server === server).flatMap((s) => s.inputs ?? plan.inputs)),
    ];
    if (!assets.length) continue;
    const staged = await ctx.executeTool("asset_stage", { server, assets });
    if (staged.isError)
      throw new Error(
        "计划预暂存失败：" +
          staged.result.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join(" "),
      );
  }
  plan.status = plan.steps.every((step) => step.status === "done" || step.status === "skipped") ? "done" : "approved";
  return savePlan(pi, ctx, plan);
}

function output<T>(details: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

export default function planExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    const plan = currentPlan(ctx);
    if (plan)
      event.systemPromptOptions.sections.rspi_task = [
        plan.taskId + " " + plan.status + " · " + plan.goal,
        "outputs/" + plan.taskId,
        ...plan.steps.map((s) => s.id + " " + s.status + " " + s.title),
      ].join("\n");
  });
  if (process.env.RSPI_SUBAGENT === "1") return;
  pi.on("agent_settled", (event, ctx) => {
    const plan = currentPlan(ctx);
    if (
      !plan?.implicit ||
      plan.status !== "running" ||
      plan.steps.length !== 1 ||
      plan.steps[0].executor !== "main"
    )
      return;
    const final = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "message" && e.message.role === "assistant");
    const message =
      final?.type === "message" && final.message.role === "assistant" ? final.message : undefined;
    const failed = message?.stopReason === "error";
    const step = plan.steps[0];
    step.status = event.aborted || failed ? "failed" : "done";
    plan.status = event.aborted ? "cancelled" : step.status;
    step.metrics = { ...step.metrics, endedAt: new Date().toISOString() };
    step.result = {
      summary:
        message?.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join(" ")
          .slice(0, 2000) || plan.goal,
      assets: listProjectAssets(ctx.cwd, plan.taskId).map((a) => a.assetId),
    };
    savePlan(pi, ctx, plan);
  });
  function requestApproval(plan: Plan, ctx: ExtensionToolContext, signal?: AbortSignal) {
    return approve(
      pi,
      plan,
      ctx,
      () => {
        if (sessionPlanningReadOnly(ctx.sessionManager)) ctx.ui.setStatus("rspi-plan-mode", undefined);
        setSessionPlanningReadOnly(ctx.sessionManager, false);
      },
      signal,
    );
  }
  pi.registerCommand("plan", {
    description: "切换只读规划模式，或附带任务内容直接开始只读规划",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const normalized = trimmed.toLowerCase();
      if (!trimmed || normalized === "on" || normalized === "off") {
        const readOnly =
          normalized === "on" ? true : normalized === "off" ? false : !sessionPlanningReadOnly(ctx.sessionManager);
        const changed = sessionPlanningReadOnly(ctx.sessionManager) !== readOnly;
        setSessionPlanningReadOnly(ctx.sessionManager, readOnly);
        ctx.ui.setStatus("rspi-plan-mode", readOnly ? "只读规划" : undefined);
        if (changed || !trimmed) {
          ctx.ui.notify(readOnly ? "已进入只读规划" : "已退出只读规划", "info");
        }
        return;
      }
      if (!sessionPlanningReadOnly(ctx.sessionManager)) {
        setSessionPlanningReadOnly(ctx.sessionManager, true);
        ctx.ui.setStatus("rspi-plan-mode", "只读规划");
        ctx.ui.notify("已进入只读规划", "info");
      }
      pi.sendUserMessage(trimmed, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });
  pi.registerCommand("todos", {
    description: "查看当前计划进度",
    handler: async (_args, ctx) => {
      const plan = currentPlan(ctx);
      ctx.ui.notify(
        plan?.steps.map((s) => s.id + " " + s.status + " " + s.title).join("\n") || "没有活动计划",
        "info",
      );
    },
  });
  pi.on("session_start", (_, ctx) => {
    setSessionPlanningReadOnly(ctx.sessionManager, false);
  });
  pi.registerTool({
    name: "plan_create",
    label: "创建计划",
    description: "Plan inspected inputs and request approval before execution.",
    parameters: Type.Object({ goal: text, inputs: ids, steps: Type.Array(stepSchema, { minItems: 1 }) }),
    executionMode: "sequential",
    async execute(_id, args, signal, _update, ctx) {
      const previous = currentPlan(ctx);
      const active = previous && !["done", "failed", "cancelled"].includes(previous.status);
      if (active && !previous.implicit) throw new Error("已有活动计划，请用 plan_update 修订或取消");
      const plan: Plan = {
        ...args,
        taskId: active ? previous.taskId : taskId(),
        status: "draft",
        steps: args.steps.map((s) => ({ ...s, status: "pending" })),
        revisions: [],
      };
      checkPlan(ctx, plan);
      savePlan(pi, ctx, plan);
      return output(await requestApproval(plan, ctx, signal));
    },
  });
  pi.registerTool({
    name: "plan_ready",
    label: "就绪步骤",
    description: "List pending steps whose dependencies have finished.",
    parameters: Type.Object({}),
    async execute(_id, _args, _signal, _update, ctx) {
      const plan = currentPlan(ctx);
      return output({
        taskId: plan?.taskId,
        steps:
          plan && ["approved", "running"].includes(plan.status)
            ? plan.steps.filter((s) => s.status === "pending" && satisfied(plan, s))
            : [],
      });
    },
  });
  pi.registerTool({
    name: "plan_update",
    label: "更新计划",
    description: "Revise plan steps or record progress, evidence, and reasons.",
    executionMode: "sequential",
    parameters: Type.Object({
      stepId: Type.Optional(text),
      status: Type.Optional(stepStatus),
      result: Type.Optional(resultSchema),
      cancel: Type.Optional(Type.Boolean()),
      steps: Type.Optional(Type.Array(stepSchema, { minItems: 1 })),
      reason: Type.Optional(text),
      approve: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, args, signal, _update, ctx) {
      const plan = currentPlan(ctx);
      if (!plan || ["failed", "cancelled"].includes(plan.status))
        throw new Error("没有可更新的活动计划");
      if (plan.status === "done") {
        const target = plan.steps.find((step) => step.id === args.stepId);
        if (
          target?.status !== "done" || args.cancel || args.steps || args.approve ||
          (args.status !== undefined && args.status !== target.status) ||
          (args.result !== undefined && !isDeepStrictEqual(args.result, target.result)) ||
          (args.reason !== undefined && !plan.revisions.some((revision) => matchesRevision(revision, args)))
        ) {
          throw new Error("计划已完成，不能修改步骤或结果");
        }
        return output(plan);
      }
      if (args.cancel) {
        plan.status = "cancelled";
        plan.revisions.push({
          at: new Date().toISOString(),
          reason: args.reason ?? "取消任务",
          diff: "cancelled",
        });
        return output(savePlan(pi, ctx, plan));
      }
      if (args.steps) {
        if (!args.reason) throw new Error("修改步骤需要说明原因");
        if (plan.steps.some((step) => step.status === "running"))
          throw new Error("请先结束运行中的步骤，再修订计划结构");
        const steps = args.steps.map((step): PlanStep => ({ ...step, status: "pending" }));
        checkPlan(ctx, { ...plan, steps });
        plan.steps = restoreStepProgress(plan, steps);
        plan.status = "draft";
      }
      if (!args.steps && args.stepId) {
        if (plan.status === "draft") throw new Error("请先确认计划");
        const step = plan.steps.find((s) => s.id === args.stepId);
        if (!step) throw new Error("未知步骤 " + args.stepId);
        if ((args.status === "running" || args.status === "done") && !satisfied(plan, step))
          throw new Error("步骤依赖尚未完成");
        for (const id of args.result?.assets ?? [])
          if (!getAsset(ctx.cwd, id)) throw new Error("未知结果资产 " + id);
        if (args.status) step.status = args.status;
        if (args.result) step.result = args.result;
        const now = new Date().toISOString();
        step.metrics ??= {};
        if (step.status === "running" || step.status === "done") step.metrics.startedAt ??= now;
        if (["done", "failed", "skipped"].includes(step.status)) step.metrics.endedAt = now;
        plan.status =
          step.status === "failed"
            ? "failed"
            : plan.steps.every((s) => ["done", "skipped"].includes(s.status))
              ? "done"
              : "running";
      }
      plan.revisions.push({
        at: new Date().toISOString(),
        reason: args.reason ?? "更新步骤进度",
        diff: JSON.stringify(args),
      });
      savePlan(pi, ctx, plan);
      if (plan.status === "draft" && (args.approve || args.steps)) await requestApproval(plan, ctx, signal);
      return output(plan);
    },
  });
}

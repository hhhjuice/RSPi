import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_SUBAGENT_NAMES,
  getAgentDir,
  getAsset,
  getTransferUsage,
  isBuiltinSubagentName,
  loadConfig,
  parseSubagentMarkdown,
  resolveAssetFile,
  SUBAGENT_NAME_RE,
} from "@rspi/core";
import { getTaskDir, projectDirectory } from "@rspi/core/paths";
import { currentPlan, ensureTask, savePlan } from "@rspi/core/tasks";
import type { Plan } from "@rspi/protocol";
import { Type } from "typebox";
import { addUsage, ChildRunError, emptyUsage, runChild } from "./child.js";
export { runChild };

function resolveBuiltInRolePath(name: string): string | undefined {
  const candidates = [
    process.argv[1] ? join(dirname(process.argv[1]), "agents", name + ".md") : "",
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "resources", "agents", name + ".md"),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

function loadRole(cwd: string, name: string, trusted: boolean) {
  if (!SUBAGENT_NAME_RE.test(name)) throw new Error("无效的角色名称");
  const projectPath = join(".pi", "agents", name + ".md");
  const fromProject = trusted && existsSync(join(cwd, projectPath));
  const base = fromProject ? cwd : getAgentDir(),
    path = fromProject ? projectPath : join("agents", name + ".md");
  let source = existsSync(join(base, path)) ? readFileSync(resolveAssetFile(base, path), "utf8") : "";
  // Earlier init templates were empty. The CLI distribution includes the three default roles.
  if (!fromProject && !source.trim() && isBuiltinSubagentName(name)) {
    const builtIn = resolveBuiltInRolePath(name);
    if (builtIn) source = readFileSync(builtIn, "utf8");
  }
  if (!source.trim()) throw new Error("找不到角色 " + name + "，请运行 rspi init");
  const parsed = parseSubagentMarkdown(source, name);
  return {
    name: parsed.name,
    description: parsed.description,
    tools: parsed.tools.join(","),
    prompt: parsed.prompt,
    model: parsed.model,
    maxTurns: parsed.maxTurns,
  };
}

function scanRoleNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((entry) => entry.endsWith(".md"))
      .map((entry) => entry.slice(0, -3))
      .filter((name) => SUBAGENT_NAME_RE.test(name));
  } catch {
    return [];
  }
}

export function listAvailableRoles(cwd: string, trusted: boolean) {
  const names = new Set<string>(BUILTIN_SUBAGENT_NAMES);
  for (const name of scanRoleNames(join(getAgentDir(), "agents"))) names.add(name);
  if (trusted) {
    for (const name of scanRoleNames(join(cwd, ".pi", "agents"))) names.add(name);
  }
  const roles: ReturnType<typeof loadRole>[] = [];
  for (const name of Array.from(names).sort((a, b) => a.localeCompare(b))) {
    try {
      roles.push(loadRole(cwd, name, trusted));
    } catch {
      // Skip invalid or unreadable role files so prompt injection remains resilient.
    }
  }
  return roles;
}

interface TaskProgress {
  agent: string;
  stepId?: string;
  status: "pending" | "running" | "done" | "failed";
  summary?: string;
  assets: string[];
  tokens?: number;
  log?: string;
}
function finishStep(plan: Plan, item: TaskProgress, batchActive: boolean, model?: string) {
  const step = plan.steps.find((s) => s.id === item.stepId);
  if (!step) return false;
  step.status = item.status;
  const now = new Date().toISOString();
  step.metrics ??= {};
  if (item.status === "running") {
    step.metrics.startedAt = now;
    step.metrics.model = model;
  } else {
    step.metrics.endedAt = now;
    step.metrics.tokens = item.tokens;
    step.result = { summary: item.summary ?? "", assets: item.assets };
  }
  plan.status = plan.steps.every((s) => s.status === "done" || s.status === "skipped")
    ? "done"
    : !batchActive && plan.steps.some((s) => s.status === "failed")
      ? "failed"
      : "running";
  return true;
}

export default function subagentExtension(pi: ExtensionAPI) {
  if (process.env.RSPI_SUBAGENT === "1") return;
  pi.on("before_agent_start", (event, ctx) => {
    const roles = listAvailableRoles(ctx.cwd, ctx.isProjectTrusted());
    if (!roles.length) return;
    event.systemPromptOptions.sections.rspi_subagents = [
      "Available subagent roles for dispatch:",
      ...roles.map(
        (role) =>
          `- ${role.name}: ${role.description || "Custom role"} (tools: ${role.tools}; maxTurns: ${role.maxTurns}${role.model ? `; model: ${role.model}` : ""})`,
      ),
    ].join("\n");
  });
  pi.registerTool({
    name: "dispatch",
    label: "派遣子任务",
    description:
      "Run independent approved steps in isolated role processes, reporting progress and evidence.",
    executionMode: "sequential",
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          agent: Type.String({ pattern: "^[a-zA-Z0-9_-]+$" }),
          prompt: Type.String({ minLength: 1 }),
          stepId: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]+$" })),
        }),
        { minItems: 1, maxItems: 8 },
      ),
    }),
    async execute(_call, args, signal, onUpdate, ctx) {
      const trusted = ctx.isProjectTrusted();
      const { config } = loadConfig({ workspace: ctx.cwd, trusted });
      if (!args.tasks.length || args.tasks.length > config.subagent.maxTasks)
        throw new Error("子任务数量超过配置");
      let plan = currentPlan(ctx);
      const explicit = args.tasks.some((t) => t.stepId !== undefined);
      if (explicit && args.tasks.some((t) => !t.stepId))
        throw new Error("同一批已规划的子任务都需要指定 stepId");
      if (explicit && !plan) throw new Error("步骤需要已确认的计划");
      if (plan && !["approved", "running"].includes(plan.status)) {
        if (explicit || plan.status === "draft") throw new Error("任务计划尚未获批或已经结束");
        plan = undefined;
      }
      const roles = args.tasks.map((t) => loadRole(ctx.cwd, t.agent, trusted));
      plan ??= ensureTask(pi, ctx, "派遣子任务");
      const id = plan.taskId;
      const assigned = new Set<string>();
      for (const t of args.tasks) {
        if (!t.stepId) {
          if (!plan.implicit) throw new Error("已批准的计划需要指定 stepId");
          continue;
        }
        const step = plan.steps.find((s) => s.id === t.stepId);
        if (
          !step ||
          step.executor !== t.agent ||
          step.status !== "pending" ||
          assigned.has(step.id) ||
          !step.dependsOn.every((dep) =>
            plan!.steps.some((s) => s.id === dep && ["done", "skipped"].includes(s.status)),
          )
        ) {
          throw new Error("步骤未就绪、执行者不匹配或步骤重复 " + t.stepId);
        }
        assigned.add(step.id);
        if (step.server) {
          const assets = step.inputs ?? plan.inputs;
          if (assets.length) {
            const staged = await ctx.executeTool("asset_stage", { assets, server: step.server });
            if (staged.isError) throw new Error("步骤预暂存失败");
          }
        }
      }
      const items: TaskProgress[] = args.tasks.map((t, i) => ({
        agent: t.agent,
        stepId: t.stepId ?? "step-" + (i + 1),
        status: "pending",
        assets: [],
      }));
      if (plan.implicit && !explicit) {
        plan.steps = items.map((item, i) => ({
          id: item.stepId!,
          title: args.tasks[i].prompt,
          executor: item.agent,
          dependsOn: [],
          status: "pending",
        }));
        savePlan(pi, ctx, plan);
      }
      const usage = emptyUsage();
      const update = () =>
        onUpdate?.({
          content: [{ type: "text", text: items.map((s) => s.agent + " " + s.status).join("\n") }],
          details: { taskId: id, tasks: items.map((item) => ({ ...item, assets: [...item.assets] })) },
        });
      function persist(item: TaskProgress, model?: string) {
        const fresh = currentPlan(ctx);
        const batchActive = items.some((s) => s.status === "running" || s.status === "pending");
        if (fresh && fresh.taskId === id && finishStep(fresh, item, batchActive, model)) {
          const step = fresh.steps.find((s) => s.id === item.stepId)!;
          Object.assign(step.metrics!, getTransferUsage(ctx.cwd, id, item.stepId));
          savePlan(pi, ctx, fresh);
        }
        update();
      }
      let next = 0;
      async function consume() {
        while (next < items.length) {
          const i = next++;
          const item = items[i],
            role = roles[i],
            model = role.model ?? (ctx.model ? ctx.model.provider + "/" + ctx.model.id : undefined);
          const stepId = item.stepId ?? "step-" + randomUUID().slice(0, 8);
          try {
            signal?.throwIfAborted();
            const dir = projectDirectory(
              ctx.cwd,
              relative(ctx.cwd, join(getTaskDir(ctx.cwd, id), "steps", stepId)),
            );
            const log = join(dir, randomUUID() + ".jsonl");
            item.log = relative(ctx.cwd, log);
            item.status = "running";
            persist(item, model);
            const argsForChild = [
              "--mode",
              "json",
              "-p",
              "--no-session",
              trusted ? "--approve" : "--no-approve",
              "--tools",
              role.tools,
              ...(model ? ["--model", model] : []),
              "--append-system-prompt",
              role.prompt,
              "--",
              "Step assignment:\n" + args.tasks[i].prompt,
            ];
            const result = await runChild({
              cli: process.argv[1],
              cwd: ctx.cwd,
              args: argsForChild,
              signal,
              log,
              maxTurns: role.maxTurns,
              env: { RSPI_SUBAGENT: "1", RSPI_TASK_ID: id, RSPI_STEP_ID: stepId, RSPI_STEP_DIR: dir },
              onActivity: (tool) => {
                item.summary = tool;
                update();
              },
              onEntry: (entry) => {
                if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") return;
                if (
                  entry.customType === "rspi-asset" &&
                  "assetId" in entry.data &&
                  typeof entry.data.assetId === "string"
                ) {
                  const asset = getAsset(ctx.cwd, entry.data.assetId);
                  if (asset?.taskId === id) {
                    if (!item.assets.includes(asset.assetId)) item.assets.push(asset.assetId);
                    pi.appendEntry("rspi-asset", asset);
                  }
                } else if (
                  entry.customType === "rspi-report" &&
                  "taskId" in entry.data &&
                  entry.data.taskId === id
                ) {
                  pi.appendEntry("rspi-report", entry.data);
                }
              },
            });
            item.status = "done";
            item.summary = result.summary;
            item.tokens = result.tokens;
            addUsage(usage, result.usage);
          } catch (error) {
            if (error instanceof ChildRunError) {
              item.tokens = error.usage.totalTokens;
              addUsage(usage, error.usage);
            }
            item.status = "failed";
            item.summary = error instanceof Error ? error.message : String(error);
          }
          persist(item, model);
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(config.subagent.maxConcurrency, items.length) }, consume),
      );
      const settled = currentPlan(ctx);
      const finishedNote =
        settled && settled.taskId === id && settled.status === "done"
          ? "\n[提示] 计划所有步骤已完成（status=done），任务已自动闭环，无需再调用 plan_update。"
          : "";
      return {
        content: [
          {
            type: "text",
            text:
              items
                .map((i) => i.agent + " " + i.status + " " + i.summary + " " + i.assets.join(" "))
                .join("\n") + finishedNote,
          },
        ],
        details: { taskId: id, tasks: items },
        usage,
        isError: items.some((i) => i.status === "failed"),
      };
    },
  });
}

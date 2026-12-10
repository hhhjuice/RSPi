import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plan, SessionEntry } from "@rspi/protocol";
import { withLedger, withTx } from "./db/index.js";
import { getTaskDir, projectDirectory, writeProjectFile } from "./paths.js";
import { ledgerPath } from "./registry/index.js";

interface TaskContext { cwd: string; sessionManager: { getBranch(): SessionEntry[] }; }
interface EntryWriter { appendEntry(type: string, data: unknown): void; }
const snapshots = new WeakMap<Plan, string>();

export function activeTaskId(ctx: TaskContext): string | undefined {
  if (process.env.RSPI_SUBAGENT === "1") return process.env.RSPI_TASK_ID;
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i];
    if (e.type === "custom" && (e.customType === "rspi-task" || e.customType === "rspi-plan") && typeof (e.data as Partial<Plan> | undefined)?.taskId === "string")
      return (e.data as Plan).taskId;
  }
}

export function readPlan(cwd: string, id: string): Plan | undefined {
  const dbPath = ledgerPath(cwd);
  return existsSync(dbPath) ? withLedger(dbPath, true, (_, s) => {
    const row = s("SELECT plan_json FROM tasks WHERE task_id=?").get(id);
    if (!row?.plan_json) return;
    const json = String(row.plan_json), plan: Plan = JSON.parse(json);
    snapshots.set(plan, json);
    return plan;
  }) : undefined;
}

export const currentPlan = (ctx: TaskContext): Plan | undefined => { const id = activeTaskId(ctx); return id ? readPlan(ctx.cwd, id) : undefined; };
export const taskId = () => "t-" + randomUUID().slice(0, 12);

export function savePlan(pi: EntryWriter, ctx: TaskContext, plan: Plan): Plan {
  if (process.env.RSPI_SUBAGENT === "1") throw new Error("计划只能由父会话写入");
  const dir = getTaskDir(ctx.cwd, plan.taskId);
  projectDirectory(ctx.cwd, relative(ctx.cwd, dir));
  projectDirectory(ctx.cwd, ".pi/rspi");
  const { json, statusChanged } = withTx(ledgerPath(ctx.cwd), (_, s) => {
    const prev = s("SELECT status,plan_json FROM tasks WHERE task_id=?").get(plan.taskId), expected = snapshots.get(plan);
    if (expected !== undefined && expected !== prev?.plan_json) throw new Error("计划已更新，请读取最新步骤后重试");
    const json = JSON.stringify(plan, null, 2);
    s("INSERT INTO tasks(task_id,goal,status,plan_json) VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET goal=excluded.goal,status=excluded.status,plan_json=excluded.plan_json").run(plan.taskId, plan.goal, plan.status, json);
    writeProjectFile(ctx.cwd, relative(ctx.cwd, join(dir, "plan.json")), json);
    return { json, statusChanged: prev?.status !== plan.status };
  });
  snapshots.set(plan, json);
  if (statusChanged) pi.appendEntry("rspi-task", { taskId: plan.taskId, goal: plan.goal, status: plan.status });
  pi.appendEntry("rspi-plan", plan);
  return plan;
}

export function ensureTask(pi: EntryWriter, ctx: TaskContext, goal: string): Plan {
  const plan = currentPlan(ctx);
  if (plan && !["done", "failed", "cancelled"].includes(plan.status)) return plan;
  if (process.env.RSPI_SUBAGENT === "1") throw new Error("子会话需要已存在的活动任务");
  return savePlan(pi, ctx, {
    taskId: taskId(), goal, implicit: true, status: "running", inputs: [], revisions: [],
    steps: [{ id: "s1", title: goal, executor: "main", dependsOn: [], status: "running", metrics: { startedAt: new Date().toISOString() } }],
  });
}

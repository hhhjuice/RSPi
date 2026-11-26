import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Plan, SessionEntry } from "@rspi/protocol";
import { getTaskDir, projectDirectory, writeProjectFile } from "./paths.js";
import { ledgerPath } from "./registry/index.js";
import { openDatabase } from "./db/index.js";
import { relative, join } from "node:path";

interface TaskContext {
  cwd: string;
  sessionManager: { getBranch(): SessionEntry[] };
}
interface EntryWriter {
  appendEntry(type: string, data: unknown): void;
}

// Keep the database snapshot outside serialized Pi entries so other parent sessions can detect a stale write.
const snapshots = new WeakMap<Plan, string>();

export function activeTaskId(ctx: TaskContext): string | undefined {
  if (process.env.RSPI_SUBAGENT === "1") return process.env.RSPI_TASK_ID;
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type !== "custom" || !["rspi-task", "rspi-plan"].includes(entry.customType)) continue;
    const data = entry.data as Partial<Plan> | undefined;
    if (typeof data?.taskId === "string") return data.taskId;
  }
}

export function readPlan(cwd: string, id: string): Plan | undefined {
  const dbPath = ledgerPath(cwd);
  if (!existsSync(dbPath)) return;
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT plan_json FROM tasks WHERE task_id=?").get(id);
    if (!row?.plan_json) return;
    const json = String(row.plan_json);
    const plan: Plan = JSON.parse(json);
    snapshots.set(plan, json);
    return plan;
  } finally {
    db.close();
  }
}

export function currentPlan(ctx: TaskContext): Plan | undefined {
  const id = activeTaskId(ctx);
  return id ? readPlan(ctx.cwd, id) : undefined;
}

export function savePlan(pi: EntryWriter, ctx: TaskContext, plan: Plan): Plan {
  if (process.env.RSPI_SUBAGENT === "1") throw new Error("计划只能由父会话写入");
  const dir = getTaskDir(ctx.cwd, plan.taskId);
  projectDirectory(ctx.cwd, relative(ctx.cwd, dir));
  projectDirectory(ctx.cwd, ".pi/rspi");
  const db = openDatabase(ledgerPath(ctx.cwd));
  try {
    db.exec("BEGIN IMMEDIATE");
    const previous = db.prepare("SELECT status,plan_json FROM tasks WHERE task_id=?").get(plan.taskId);
    const expected = snapshots.get(plan);
    if (expected !== undefined && expected !== previous?.plan_json)
      throw new Error("计划已更新，请读取最新步骤后重试");
    const json = JSON.stringify(plan, null, 2);
    db.prepare(
      `INSERT INTO tasks(task_id,goal,status,plan_json) VALUES(?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET goal=excluded.goal,status=excluded.status,plan_json=excluded.plan_json`,
    ).run(plan.taskId, plan.goal, plan.status, json);
    writeProjectFile(ctx.cwd, relative(ctx.cwd, join(dir, "plan.json")), json);
    db.exec("COMMIT");
    snapshots.set(plan, json);
    if (previous?.status !== plan.status)
      pi.appendEntry("rspi-task", { taskId: plan.taskId, goal: plan.goal, status: plan.status });
    pi.appendEntry("rspi-plan", plan);
    return plan;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export const taskId = () => "t-" + randomUUID().slice(0, 12);

export function ensureTask(pi: EntryWriter, ctx: TaskContext, goal: string): Plan {
  const plan = currentPlan(ctx);
  if (plan && !["done", "failed", "cancelled"].includes(plan.status)) return plan;
  if (process.env.RSPI_SUBAGENT === "1") throw new Error("子会话需要已存在的活动任务");
  return savePlan(pi, ctx, {
    taskId: taskId(),
    goal,
    implicit: true,
    status: "running",
    inputs: [],
    revisions: [],
    steps: [
      {
        id: "s1",
        title: goal,
        executor: "main",
        dependsOn: [],
        status: "running",
        metrics: { startedAt: new Date().toISOString() },
      },
    ],
  });
}

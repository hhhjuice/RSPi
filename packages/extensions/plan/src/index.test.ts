import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionPlanningReadOnly } from "@rspi/core";
import { currentPlan, ensureTask, readPlan, savePlan } from "@rspi/core/tasks";
import type { Plan } from "@rspi/protocol";
import { afterEach, expect, test } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import plan from "./index.js";

const tmp = makeTempDirs();
const setup = () => extensionHarness(plan, tmp.create("rspi-plan-"));
afterEach(() => tmp.clean());
const s1 = { id: "s1", title: "勘查", executor: "main", dependsOn: [] };
const s2 = { id: "s2", title: "核验", executor: "main", dependsOn: ["s1"] };
const base = { goal: "核验结果", inputs: [], steps: [s1, s2] };

test("publishes draft before approval, enforces deps/stale snapshots, caps rspi_task, and settles implicit tasks", async () => {
  const h = setup();
  h.ui.select.mockImplementation(async () => { expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-plan", data: { status: "draft" } }); return "执行"; });
  const created = (await h.run("plan_create", base)).details as Plan;
  expect(created.status).toBe("approved");
  expect((await h.run("plan_ready", {})).details).toMatchObject({ steps: [{ id: "s1" }] });
  await expect(h.run("plan_update", { stepId: "s2", status: "running" })).rejects.toThrow(/依赖/);

  const stale = readPlan(h.ctx.cwd, created.taskId)!;
  await h.run("plan_update", { stepId: "s1", status: "done", reason: "已核验" });
  stale.steps[1].status = "done";
  expect(() => savePlan({ appendEntry: () => {} }, h.ctx, stale)).toThrow(/已更新/);
  expect(JSON.parse(readFileSync(join(h.ctx.cwd, "outputs", created.taskId, "plan.json"), "utf8"))).toMatchObject({ steps: [{ status: "done" }, { status: "pending" }] });
  expect((await h.run("plan_ready", {})).details).toMatchObject({ steps: [{ id: "s2" }] });

  // Caps oversized step title in rspi_task section
  const h2 = setup();
  const imp = ensureTask(h2.writer, h2.ctx, "概览 " + "长".repeat(400));
  const sec: Record<string, string> = {};
  await h2.emit("before_agent_start", { systemPromptOptions: { sections: sec } });
  expect(sec.rspi_task.length).toBeLessThan(500);
  await h2.emit("agent_settled", { aborted: false });
  expect(currentPlan(h2.ctx)).toMatchObject({ taskId: imp.taskId, status: "done", steps: [{ status: "done" }] });
});

test("revisions invalidate downstream steps, wait for running steps, complete if all done, and replay idempotently", async () => {
  const h = setup();
  const s3 = { id: "s3", title: "出图", executor: "main", dependsOn: ["s2"] }, s4 = { id: "s4", title: "资料核查", executor: "main", dependsOn: [] };
  await h.run("plan_create", { ...base, steps: [{ ...s1, tools: ["geo_view"] }, s2, s3, s4] });
  await h.run("plan_update", { stepId: "s1", status: "running" });
  await expect(h.run("plan_update", { steps: [{ ...s1, title: "改动" }, s2], reason: "改" })).rejects.toThrow(/运行/);
  for (const stepId of ["s1", "s2", "s4"]) await h.run("plan_update", { stepId, status: "done", result: { summary: "已核验", assets: [] } });

  const rev = (await h.run("plan_update", { steps: [s4, s3, s2, { ...s1, title: "重新勘查" }], reason: "更换方法" })).details as Plan;
  expect(rev.status).toBe("approved");
  for (const id of ["s1", "s2", "s3"]) { const st = rev.steps.find((s) => s.id === id); expect(st?.status).toBe("pending"); expect(st?.result).toBeUndefined(); expect(st?.metrics).toBeUndefined(); }
  expect(rev.steps.find((s) => s.id === "s4")).toMatchObject({ status: "done", result: { summary: "已核验" } });

  // Revision dropping remaining unfinished steps completes task & enforces idempotent replay
  const h2 = setup();
  const c2 = (await h2.run("plan_create", base)).details as Plan;
  const doneArgs = { stepId: "s1", status: "done", reason: "已核验", result: { summary: "完成", assets: [], verified: true } };
  await h2.run("plan_update", doneArgs);
  const finished = await h2.run("plan_update", { steps: [s1], reason: "裁剪" });
  expect(finished.details).toMatchObject({ status: "done", steps: [{ id: "s1", status: "done" }] });
  const planPath = join(h2.ctx.cwd, "outputs", c2.taskId, "plan.json"), snap = readFileSync(planPath, "utf8"), snapEntries = structuredClone(h2.entries);
  expect((await h2.run("plan_update", { stepId: "s1", status: "done", result: { verified: true, assets: [], summary: "完成" } })).details).toEqual(finished.details);
  for (const bad of [{ result: { ...doneArgs.result, summary: "改" } }, { result: { ...doneArgs.result, assets: ["a9"] } }, { reason: "新" }, { approve: true }, { cancel: true }, { steps: [s1] }])
    await expect(h2.run("plan_update", { ...doneArgs, ...bad })).rejects.toThrow(/已完成/);
  expect(readFileSync(planPath, "utf8")).toBe(snap);
  expect(h2.entries).toEqual(snapEntries);
});

test("rejects cycles/uninspected inputs, promotes implicit task, supports /plan read-only toggle & prompt dispatch", async () => {
  const h = setup();
  expect(h.commands.has("todos")).toBe(false);
  await expect(h.run("plan_create", { ...base, steps: [{ ...s1, dependsOn: ["s2"] }, s2] })).rejects.toThrow(/循环/);
  await expect(h.run("plan_create", { ...base, inputs: ["a404"] })).rejects.toThrow(/勘查/);
  expect(h.ui.select).not.toHaveBeenCalled();

  const imp = ensureTask(h.writer, h.ctx, "概览");
  await h.command("plan", "制定遥感方案");
  expect(sessionPlanningReadOnly(h.ctx.sessionManager)).toBe(true);
  expect(h.sendUserMessage).toHaveBeenCalledWith("制定遥感方案", undefined);
  h.ui.notify.mockClear();
  await h.command("plan", "补充验证");
  expect(h.ui.notify).not.toHaveBeenCalled();
  await h.command("plan", "off");
  expect(sessionPlanningReadOnly(h.ctx.sessionManager)).toBe(false);
  await h.command("plan");
  const promoted = (await h.run("plan_create", base)).details as Plan;
  expect(promoted).toMatchObject({ taskId: imp.taskId, status: "approved" });
  expect(promoted.implicit).toBeFalsy();
  expect(h.ui.setStatus).toHaveBeenLastCalledWith("rspi-plan-mode", undefined);
  await expect(h.run("plan_create", base)).rejects.toThrow(/活动计划/);

  const h2 = setup(); h2.ui.select.mockResolvedValue("取消");
  expect((await h2.run("plan_create", base)).details).toMatchObject({ status: "cancelled" });
  await expect(h2.run("plan_update", { stepId: "s1", status: "running" })).rejects.toThrow();
});

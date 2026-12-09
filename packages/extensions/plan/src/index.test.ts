import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plan } from "@rspi/protocol";
import { afterEach, expect, test } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import plan from "./index.js";

const dirs: string[] = [];
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rspi-plan-"));
  dirs.push(dir);
  return extensionHarness(plan, dir);
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const first = { id: "s1", title: "勘查", executor: "main", dependsOn: [] };
const second = { id: "s2", title: "核验", executor: "main", dependsOn: ["s1"] };
const input = { goal: "核验结果", inputs: [], steps: [first, second] };

test("publishes the draft before approval, persists updates, and releases dependencies", async () => {
  const h = setup();
  h.ui.select.mockImplementation(async () => {
    expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-plan", data: { status: "draft" } });
    return "执行";
  });
  const created = (await h.run("plan_create", input)).details as Plan;
  expect(created.status).toBe("approved");
  expect((await h.run("plan_ready", {})).details).toMatchObject({ steps: [{ id: "s1" }] });
  await expect(h.run("plan_update", { stepId: "s2", status: "running" })).rejects.toThrow(/依赖/);
  await h.run("plan_update", { stepId: "s1", status: "done", reason: "已核验" });
  const path = join(h.ctx.cwd, "outputs", created.taskId, "plan.json");
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    steps: [{ status: "done" }, { status: "pending" }],
  });
  expect((await h.run("plan_ready", {})).details).toMatchObject({ steps: [{ id: "s2" }] });
});

test("prevents an older plan snapshot overwriting a newer update", async () => {
  const h = setup();
  const created = (await h.run("plan_create", input)).details as Plan;
  const { readPlan, savePlan } = await import("@rspi/core/tasks");
  const stale = readPlan(h.ctx.cwd, created.taskId)!;
  await h.run("plan_update", { stepId: "s1", status: "running" });
  stale.steps[1].status = "done";
  expect(() => savePlan({ appendEntry: () => {} }, h.ctx, stale)).toThrow(/已更新/);
});

test("re-approval invalidates revised steps and their dependents, retaining independent progress", async () => {
  const h = setup();
  const upstream = { ...first, tools: ["geo_view"] };
  const downstream = { id: "s3", title: "出图", executor: "main", dependsOn: ["s2"] };
  const independent = { id: "s4", title: "资料核查", executor: "main", dependsOn: [] };
  await h.run("plan_create", { ...input, steps: [upstream, second, downstream, independent] });
  for (const stepId of ["s1", "s2", "s4"]) {
    await h.run("plan_update", { stepId, status: "done", result: { summary: "已核验", assets: [] } });
  }
  const revised = (await h.run("plan_update", {
    steps: [independent, downstream, second, { ...first, title: "重新勘查" }], reason: "更换方法",
  })).details as Plan;
  expect(revised.status).toBe("approved");
  for (const id of ["s1", "s2", "s3"]) {
    const step = revised.steps.find((s) => s.id === id)!;
    expect(step.status).toBe("pending");
    expect(step.result).toBeUndefined();
    expect(step.metrics).toBeUndefined();
  }
  expect(revised.steps.find((s) => s.id === "s1")?.tools).toBeUndefined();
  expect(revised.steps.find((s) => s.id === "s4")).toMatchObject({ status: "done", result: { summary: "已核验" } });
  const ready = (await h.run("plan_ready", {})).details as { steps: Plan["steps"] };
  expect(ready.steps.map((s) => s.id)).toEqual(["s1"]);
});

test("waits for running steps before revising a plan's structure", async () => {
  const h = setup();
  await h.run("plan_create", input);
  await h.run("plan_update", { stepId: "s1", status: "running" });
  await expect(h.run("plan_update", {
    steps: [{ ...first, title: "改动" }, second], reason: "重新核验",
  })).rejects.toThrow(/运行/);
  expect(h.ui.select).toHaveBeenCalledTimes(1);
});

test("completes the task when an approved revision removes the last unfinished step", async () => {
  const h = setup();
  await h.run("plan_create", input);
  await h.run("plan_update", { stepId: "s1", status: "done" });
  const approved = await h.run("plan_update", { steps: [first], reason: "剩余步骤无需重复核验" });
  expect(approved.details).toMatchObject({ status: "done", steps: [{ id: "s1", status: "done" }] });
  expect((await h.run("plan_ready", {})).details).toMatchObject({ steps: [] });
  expect((await h.run("plan_update", { stepId: "s1", status: "done" })).details).toMatchObject({
    status: "done",
    steps: [{ id: "s1", status: "done" }],
  });
});

test("settling a simple view finishes its implicit task", async () => {
  const h = setup();
  const { ensureTask, currentPlan } = await import("@rspi/core/tasks");
  ensureTask(h.writer, h.ctx, "概览");
  await h.emit("agent_settled", { aborted: false });
  expect(currentPlan(h.ctx)).toMatchObject({ status: "done", steps: [{ status: "done" }] });
});

test("only replays an equivalent completed step without writing a revision or entry", async () => {
  const h = setup();
  const created = (await h.run("plan_create", { ...input, steps: [first] })).details as Plan;
  const completion = {
    stepId: "s1", status: "done", reason: "已核验", result: { summary: "已完成", assets: [], verified: true },
  };
  const done = await h.run("plan_update", completion);
  const path = join(h.ctx.cwd, "outputs", created.taskId, "plan.json");
  const saved = readFileSync(path, "utf8");
  const entries = structuredClone(h.entries);
  expect((await h.run("plan_update", {
    reason: completion.reason, result: { verified: true, assets: [], summary: "已完成" }, status: "done", stepId: "s1",
  })).details).toEqual(done.details);
  const changes = [
    { result: { ...completion.result, summary: "新摘要" } },
    { result: { ...completion.result, assets: ["a99"] } },
    { result: { ...completion.result, verified: false } },
    { reason: "新原因" },
    { approve: true },
    { cancel: true },
    { steps: [first] },
  ];
  for (const change of changes) {
    await expect(h.run("plan_update", { ...completion, ...change })).rejects.toThrow(/已完成/);
  }
  expect(readFileSync(path, "utf8")).toBe(saved);
  expect(h.entries).toEqual(entries);
});

test("promotes preflight output into the approved task and exits read-only planning upon approval", async () => {
  const h = setup();
  expect(h.commands.has("todos")).toBe(false);
  const { ensureTask } = await import("@rspi/core/tasks");
  const implicit = ensureTask(h.writer, h.ctx, "概览");
  await h.command("plan");
  const approved = (await h.run("plan_create", input)).details as Plan;
  expect(approved.taskId).toBe(implicit.taskId);
  expect(approved.implicit).toBeFalsy();
  expect(h.ui.setStatus).toHaveBeenLastCalledWith("rspi-plan-mode", undefined);
  await expect(h.run("plan_create", input)).rejects.toThrow(/活动计划/);
});

test("rejects cycles and uninspected assets before approval; cancellation prevents execution", async () => {
  const h = setup();
  await expect(
    h.run("plan_create", { ...input, steps: [{ ...first, dependsOn: ["s2"] }, second] }),
  ).rejects.toThrow(/循环/);
  await expect(h.run("plan_create", { ...input, inputs: ["a404"] })).rejects.toThrow(/勘查/);
  expect(h.ui.select).not.toHaveBeenCalled();
  h.ui.select.mockResolvedValue("取消");
  expect((await h.run("plan_create", input)).details).toMatchObject({ status: "cancelled" });
  await expect(h.run("plan_update", { stepId: "s1", status: "running" })).rejects.toThrow();
});

test("/plan with prompt enters read-only planning idempotently and dispatches user message", async () => {
  const h = setup();
  const { sessionPlanningReadOnly } = await import("@rspi/core");

  await h.command("plan", "请结合当前项目数据，帮我制定一份遥感分析方案。");
  expect(sessionPlanningReadOnly(h.ctx.sessionManager)).toBe(true);
  expect(h.ui.setStatus).toHaveBeenCalledWith("rspi-plan-mode", "只读规划");
  expect(h.ui.notify).toHaveBeenCalledWith("已进入只读规划", "info");
  expect(h.sendUserMessage).toHaveBeenCalledWith("请结合当前项目数据，帮我制定一份遥感分析方案。", undefined);

  // 已处于只读规划时再次附带任务内容，不会退出只读规划且继续发送消息
  h.ui.notify.mockClear();
  await h.command("plan", "补充精度验证步骤");
  expect(sessionPlanningReadOnly(h.ctx.sessionManager)).toBe(true);
  expect(h.ui.notify).not.toHaveBeenCalled();
  expect(h.sendUserMessage).toHaveBeenLastCalledWith("补充精度验证步骤", undefined);

  // /plan on/off 幂等切换，不发送用户消息
  await h.command("plan", "off");
  expect(sessionPlanningReadOnly(h.ctx.sessionManager)).toBe(false);
  expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
});

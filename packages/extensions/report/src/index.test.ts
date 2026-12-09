import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPlan } from "@rspi/core/tasks";
import { expect, test } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import report, { exportManifest, mainUsage } from "./index.js";
import type { Plan, PlanStep, SessionEntry } from "@rspi/protocol";

test("attributes main model turns across a preflight, two tasks, and independent child usage", () => {
  const message = (role: string, tokens = 0) => ({
    type: "message",
    message: { role, model: "m", provider: "local", usage: { totalTokens: tokens } },
  });
  const task = (taskId: string, status: string) => ({
    type: "custom",
    customType: "rspi-task",
    data: { taskId, status },
  });
  const entries = [
    message("user"),
    message("assistant", 10),
    task("t1", "running"),
    message("assistant", 11),
    message("toolResult", 300),
    task("t1", "done"),
    message("assistant", 4),
    message("user"),
    message("assistant", 20),
    task("t2", "approved"),
    message("assistant", 3),
  ];
  expect(mainUsage(entries as SessionEntry[], "t1")).toMatchObject({ tokens: 25, models: ["local/m"] });
  expect(mainUsage(entries as SessionEntry[], "t2")).toMatchObject({ tokens: 23 });
});

test("keeps usage on the active task when a different task's report is edited", () => {
  const message = (tokens: number) => ({ type: "message", message: {
    role: "assistant", model: "m", provider: "local", usage: { totalTokens: tokens },
  } });
  const entries = [
    { type: "custom", customType: "rspi-task", data: { taskId: "t1", status: "running" } },
    message(10),
    { type: "custom", customType: "rspi-task", data: { taskId: "t2", status: "running" } },
    { type: "custom", customType: "rspi-report", data: { taskId: "t1", path: "outputs/t1/report.md" } },
    message(20),
  ] as SessionEntry[];
  expect(mainUsage(entries, "t1").tokens).toBe(10);
  expect(mainUsage(entries, "t2").tokens).toBe(20);
});

test("clears old step usage after a revision without losing task totals", () => {
  const message = (model: string, tokens: number) => ({ type: "message", message: {
    role: "assistant", model, provider: "local", usage: { totalTokens: tokens },
  } });
  const snapshot = (step: PlanStep) => ({ type: "custom", customType: "rspi-plan", data: {
    taskId: "t1", status: "running", steps: [step],
  } });
  const first = { id: "s1", title: "勘查", executor: "main", dependsOn: [] };
  const next = { ...first, title: "重新勘查" };
  const entries = [
    snapshot({ ...first, status: "running" }), message("old", 10), snapshot({ ...first, status: "done" }),
    snapshot({ ...next, status: "pending" }), snapshot({ ...next, status: "running" }), message("new", 5),
  ] as SessionEntry[];
  const usage = mainUsage(entries, "t1");
  expect(usage.tokens).toBe(15);
  expect(usage.steps.get("s1")).toEqual({ model: "local/new", tokens: 5 });
});

test("the task manifest includes child usage from before a step was reset", () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-report-usage-"));
  try {
    const step = { id: "s1", title: "核验", executor: "reporter", dependsOn: [] };
    const plan: Plan = {
      taskId: "t1", goal: "核验", status: "done", inputs: [], revisions: [],
      steps: [{ ...step, status: "done", metrics: { tokens: 4, model: "local/new" } }],
    };
    const entry = (step: PlanStep) => ({ type: "custom", customType: "rspi-plan", data: { ...plan, steps: [step] } });
    const history = [
      entry({ ...step, status: "done", metrics: { tokens: 10, model: "local/old" } }),
      entry({ ...step, status: "pending" }),
      entry(plan.steps[0]),
    ] as SessionEntry[];
    const path = exportManifest(cwd, plan, undefined, history);
    expect(JSON.parse(readFileSync(join(cwd, path), "utf8")).metrics).toMatchObject({
      tokens: 14, models: expect.arrayContaining(["local/old", "local/new"]),
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("writes a report and manifest for an implicit task and records the evidence status", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-report-"));
  try {
    const h = extensionHarness(report, cwd);
    const input = {
      title: "现场核验",
      summary: "缺少观测",
      findings: [{ text: "云层遮挡", status: "insufficient_evidence", assets: [] }],
      methods: ["光学核验"],
      limitations: ["云层"],
    };
    await expect(
      h.run("report_write", {
        ...input,
        findings: [{ text: "不存在", status: "observed", assets: ["a404"] }],
      }),
    ).rejects.toThrow(/资产/);
    const result = (await h.run("report_write", input)).details as { path: string; taskId: string };
    expect(readFileSync(join(cwd, result.path), "utf8")).toContain("insufficient_evidence");
    const manifest = JSON.parse(readFileSync(join(cwd, "outputs", result.taskId, "manifest.json"), "utf8"));
    expect(manifest.assets[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.metrics).not.toHaveProperty("bytesUp");
    expect(manifest.metrics).not.toHaveProperty("bytesDown");
    expect(manifest).toMatchObject({
      taskId: result.taskId,
      report: { path: result.path },
      assets: [{ kind: "report" }],
    });
    const again = await h.run("report_write", { ...input, summary: "更新核验" });
    expect(again.details).toMatchObject({ taskId: result.taskId, path: result.path, summary: "更新核验" });
    expect(h.entries).toContainEqual(
      expect.objectContaining({
        customType: "rspi-report",
        data: expect.objectContaining({ path: result.path }),
      }),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("starts a new report task on the next user turn and revises old reports only by task ID", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-report-turns-"));
  try {
    const h = extensionHarness(report, cwd);
    const userTurn = (id: string) => h.entries.push({
      type: "message", id, parentId: h.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(),
      message: { role: "user", content: id, timestamp: Date.now() },
    });
    const input = { title: "初次核验", summary: "首份报告", findings: [{ text: "数据齐全", status: "observed", assets: [] }],
      methods: ["人工核验"], limitations: [] };
    userTurn("first-request");
    const first = (await h.run("report_write", input)).details as { path: string; taskId: string };
    const original = readFileSync(join(cwd, first.path), "utf8");
    const manifestPath = (taskId: string) => join(cwd, "outputs", taskId, "manifest.json");
    const oldManifest = readFileSync(manifestPath(first.taskId), "utf8");

    userTurn("second-request");
    const second = (await h.run("report_write", { ...input, title: "另一项核验", summary: "另一份报告" }))
      .details as { path: string; taskId: string };
    expect(second.taskId).not.toBe(first.taskId);
    expect(readFileSync(join(cwd, first.path), "utf8")).toBe(original);
    expect(readFileSync(manifestPath(first.taskId), "utf8")).toBe(oldManifest);
    const otherManifest = readFileSync(manifestPath(second.taskId), "utf8");

    userTurn("revise-first-report");
    const revised = (await h.run("report_write", { ...input, taskId: first.taskId, summary: "修订首份报告" })).details;
    expect(revised).toMatchObject({ taskId: first.taskId, path: first.path });
    await h.emit("tool_result", { toolName: "report_write", details: revised });
    await h.emit("agent_settled", {});
    expect(readFileSync(join(cwd, first.path), "utf8")).toContain("修订首份报告");
    expect(readFileSync(manifestPath(first.taskId), "utf8")).toContain("修订首份报告");
    expect(readFileSync(manifestPath(second.taskId), "utf8")).toBe(otherManifest);
    await expect(h.run("report_write", { ...input, taskId: "unknown" })).rejects.toThrow(/找不到任务/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a cross-session report edit preserves historical usage and survives exports from the original session", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-report-sessions-"));
  try {
    const owner = extensionHarness(report, cwd);
    const editor = extensionHarness(report, cwd);
    owner.entries.push({ type: "message", message: { role: "assistant", provider: "local", model: "m",
      usage: { totalTokens: 25 } } } as SessionEntry);
    const request = {
      title: "独立报告", summary: "初始摘要", findings: [{ text: "已核验", status: "observed", assets: [] }],
      methods: [], limitations: [],
    };
    const first = (await owner.run("report_write", request)).details as { taskId: string; path: string };
    const readManifest = () => JSON.parse(readFileSync(join(cwd, "outputs", first.taskId, "manifest.json"), "utf8"));
    expect(readManifest().metrics).toMatchObject({ tokens: 25, models: ["local/m"] });

    const latest = await editor.run("report_write", { ...request, taskId: first.taskId, summary: "新摘要" });
    await editor.emit("tool_result", { toolName: "report_write", details: latest.details });
    await editor.emit("agent_settled", {});
    const current = { report: { summary: "新摘要" }, metrics: { tokens: 25, models: ["local/m"] } };
    expect(readManifest()).toMatchObject(current);

    owner.entries.push({ type: "message", message: { role: "user", content: "查看其他资料" } } as SessionEntry);
    await owner.emit("agent_settled", {});
    expect(owner.commands.has("export")).toBe(false);
    const staleReport = owner.entries.find(
      (entry): entry is Extract<SessionEntry, { type: "custom" }> =>
        entry.type === "custom" && entry.customType === "rspi-report",
    )?.data as { taskId: string; path: string; summary: string; artifacts: string[]; updatedAt?: string };
    expect(staleReport).toMatchObject({ summary: "初始摘要" });
    exportManifest(cwd, readPlan(cwd, first.taskId)!, staleReport, owner.entries, { preserveUsage: true });
    expect(readManifest()).toMatchObject(current);
    expect(readFileSync(join(cwd, first.path), "utf8")).toContain("新摘要");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

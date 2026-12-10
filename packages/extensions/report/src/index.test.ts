import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { upsertAsset } from "@rspi/core";
import { readPlan } from "@rspi/core/tasks";
import type { Plan, PlanStep, SessionEntry } from "@rspi/protocol";
import { afterEach, expect, test } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import report, { exportManifest, mainUsage } from "./index.js";

const tmp = makeTempDirs();
afterEach(() => tmp.clean());
const msg = (role: string, tokens = 0, model = "m") => ({ type: "message", message: { role, model, provider: "local", usage: { totalTokens: tokens } } });
const taskEv = (taskId: string, status: string) => ({ type: "custom", customType: "rspi-task", data: { taskId, status } });

test("mainUsage attributes preflight, multi-task, cross-task edits, and retired child usage across revisions", () => {
  const entries = [msg("user"), msg("assistant", 10), taskEv("t1", "running"), msg("assistant", 11), msg("toolResult", 300), taskEv("t1", "done"), msg("assistant", 4), msg("user"), msg("assistant", 20), taskEv("t2", "approved"), msg("assistant", 3)] as SessionEntry[];
  expect(mainUsage(entries, "t1")).toMatchObject({ tokens: 25, models: ["local/m"] });
  expect(mainUsage(entries, "t2")).toMatchObject({ tokens: 23 });

  const cross = [taskEv("t1", "running"), msg("assistant", 10), taskEv("t2", "running"), { type: "custom", customType: "rspi-report", data: { taskId: "t1", path: "outputs/t1/report.md" } }, msg("assistant", 20)] as SessionEntry[];
  expect(mainUsage(cross, "t1").tokens).toBe(10); expect(mainUsage(cross, "t2").tokens).toBe(20);

  const s1 = { id: "s1", title: "勘查", executor: "main", dependsOn: [] }, snap = (step: PlanStep) => ({ type: "custom", customType: "rspi-plan", data: { taskId: "t1", status: "running", steps: [step] } });
  const rev = [snap({ ...s1, status: "running" }), msg("assistant", 10, "old"), snap({ ...s1, status: "done" }), snap({ ...s1, title: "重查", status: "pending" }), snap({ ...s1, title: "重查", status: "running" }), msg("assistant", 5, "new")] as SessionEntry[];
  expect(mainUsage(rev, "t1")).toMatchObject({ tokens: 15 }); expect(mainUsage(rev, "t1").steps.get("s1")).toEqual({ model: "local/new", tokens: 5 });

  const cwd = tmp.create("rspi-rep-usage-"), cs = { id: "s1", title: "核验", executor: "reporter", dependsOn: [] };
  const plan: Plan = { taskId: "t1", goal: "核验", status: "done", inputs: [], revisions: [], steps: [{ ...cs, status: "done", metrics: { tokens: 4, model: "local/new" } }] };
  const pEv = (step: PlanStep) => ({ type: "custom", customType: "rspi-plan", data: { ...plan, steps: [step] } });
  const path = exportManifest(cwd, plan, undefined, [pEv({ ...cs, status: "done", metrics: { tokens: 10, model: "local/old" } }), pEv({ ...cs, status: "pending" }), pEv(plan.steps[0])] as SessionEntry[]);
  expect(JSON.parse(readFileSync(join(cwd, path), "utf8")).metrics).toMatchObject({ tokens: 14, models: expect.arrayContaining(["local/old", "local/new"]) });
});

test("writes report/manifest, starts new tasks on new turns, and preserves usage across cross-session edits", async () => {
  const cwd = tmp.create("rspi-report-"), h = extensionHarness(report, cwd);
  const input = { title: "现场核验", summary: "首份报告", findings: [{ text: "云层遮挡", status: "insufficient_evidence", assets: [] }], methods: ["光学核验"], limitations: ["云层"] };
  await expect(h.run("report_write", { ...input, findings: [{ text: "无", status: "observed", assets: ["a404"] }] })).rejects.toThrow(/资产/);

  const userTurn = (id: string) => h.entries.push({ type: "message", id, parentId: h.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message: { role: "user", content: id, timestamp: Date.now() } });
  userTurn("u1");
  h.entries.push(msg("assistant", 25) as SessionEntry);
  const first = (await h.run("report_write", input)).details as { path: string; taskId: string };
  expect(readFileSync(join(cwd, first.path), "utf8")).toContain("insufficient_evidence");
  const mPath = (id: string) => join(cwd, "outputs", id, "manifest.json");
  const m1 = JSON.parse(readFileSync(mPath(first.taskId), "utf8"));
  expect(m1.assets[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(m1.metrics).toMatchObject({ tokens: 25, models: ["local/m"] });
  expect(m1.metrics).not.toHaveProperty("bytesUp");

  // Same turn updates same task; next turn creates new task; explicit taskId revises old task
  expect((await h.run("report_write", { ...input, summary: "同回合更新" })).details).toMatchObject({ taskId: first.taskId, path: first.path });
  userTurn("u2");
  const second = (await h.run("report_write", { ...input, title: "二号", summary: "二号报告" })).details as { path: string; taskId: string };
  expect(second.taskId).not.toBe(first.taskId);
  await expect(h.run("report_write", { ...input, taskId: "unknown" })).rejects.toThrow(/找不到任务/);

  // Cross-session edit preserves historical usage & survives stale export from owner session
  const editor = extensionHarness(report, cwd);
  const latest = await editor.run("report_write", { ...input, taskId: first.taskId, summary: "跨会话修订" });
  await editor.emit("tool_result", { toolName: "report_write", details: latest.details });
  await editor.emit("agent_settled", {});
  const cur = { report: { summary: "跨会话修订" }, metrics: { tokens: 25, models: ["local/m"] } };
  expect(JSON.parse(readFileSync(mPath(first.taskId), "utf8"))).toMatchObject(cur);

  expect(h.commands.has("export")).toBe(false);
  const stale = h.entries.find((e): e is Extract<SessionEntry, { type: "custom" }> => e.type === "custom" && e.customType === "rspi-report")?.data as { taskId: string; path: string; summary: string; artifacts: string[]; updatedAt?: string };
  exportManifest(cwd, readPlan(cwd, first.taskId)!, stale, h.entries, { preserveUsage: true });
  expect(JSON.parse(readFileSync(mPath(first.taskId), "utf8"))).toMatchObject(cur);
});

test("exportManifest resolves file-path references in plan.inputs/steps with files & sha256 and deduplicates", () => {
  const cwd = tmp.create("rspi-manifest-paths-");
  mkdirSync(join(cwd, "inputs"), { recursive: true });
  writeFileSync(join(cwd, "inputs", "scene.tif"), "raster-bytes");
  writeFileSync(join(cwd, "inputs", "scene.tfw"), "world-bytes");
  const registered = upsertAsset(cwd, { localPath: "inputs/scene.tif", dataRole: "quantitative" });
  const plan: Plan = {
    taskId: "t-paths",
    goal: "路径引用溯源",
    status: "done",
    inputs: ["inputs/scene.tif", registered.assetId],
    revisions: [],
    steps: [{ id: "s1", title: "分析", executor: "main", dependsOn: [], inputs: [join(cwd, "inputs", "scene.tif")], status: "done" }],
  };
  const mRel = exportManifest(cwd, plan);
  const manifest = JSON.parse(readFileSync(join(cwd, mRel), "utf8")) as {
    assets: Array<{ assetId: string; sha256?: string; files: Array<{ path: string; sha256: string }> }>;
  };
  expect(manifest.assets).toHaveLength(1);
  expect(manifest.assets[0]).toMatchObject({
    assetId: registered.assetId,
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(manifest.assets[0].files).toHaveLength(2);
});

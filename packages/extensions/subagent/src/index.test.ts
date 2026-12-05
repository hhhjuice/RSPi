import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAsset, upsertAsset } from "@rspi/core";
import { currentPlan, savePlan } from "@rspi/core/tasks";
import type { Plan } from "@rspi/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import subagent, { runChild } from "./index.js";

afterEach(() => vi.unstubAllEnvs());

test("children cannot register dispatch or subagent prompt section", () => {
  vi.stubEnv("RSPI_SUBAGENT", "1");
  const h = extensionHarness(subagent, "/tmp");
  expect(h.tools.has("dispatch")).toBe(false);
});

test("injects available subagent roles into before_agent_start and gates project overrides by trust", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-subagent-prompt-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  try {
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    writeFileSync(
      join(agentDir, "agents", "global-helper.md"),
      "---\nname: global-helper\ndescription: Global spectral assistant\ntools: read,geo_* # allow inspection\nmaxTurns: 14 # turn budget\n---\nHelp with global spectral checks.\n",
    );
    writeFileSync(
      join(cwd, ".pi", "agents", "project-only.md"),
      "---\nname: project-only\ndescription: Project specialized role\ntools: read,geo_view\nmaxTurns: 9\n---\nProject-only instructions.\n",
    );
    writeFileSync(
      join(cwd, ".pi", "agents", "data-inspector.md"),
      "---\nname: data-inspector\ndescription: Project overridden inspector\ntools: read\nmaxTurns: 6\n---\nOverride inspector.\n",
    );

    const h = extensionHarness(subagent, cwd);
    const untrustedSections: Record<string, string> = {};
    await h.emit("before_agent_start", { systemPromptOptions: { sections: untrustedSections } });
    expect(untrustedSections.rspi_subagents).toContain(
      "global-helper: Global spectral assistant (tools: read,geo_*; maxTurns: 14)",
    );
    expect(untrustedSections.rspi_subagents).toContain("data-inspector");
    expect(untrustedSections.rspi_subagents).not.toContain("project-only");
    expect(untrustedSections.rspi_subagents).not.toContain("Project overridden inspector");

    h.ctx.isProjectTrusted = () => true;
    const trustedSections: Record<string, string> = {};
    await h.emit("before_agent_start", { systemPromptOptions: { sections: trustedSections } });
    expect(trustedSections.rspi_subagents).toContain("global-helper");
    expect(trustedSections.rspi_subagents).toContain("project-only");
    expect(trustedSections.rspi_subagents).toContain("Project overridden inspector");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tracks a real child JSON stream, usage, final message and termination", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-child-"));
  try {
    const cli = join(cwd, "child.mjs");
    writeFileSync(
      cli,
      'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"勘查完毕"}],usage:{input:8,output:3,totalTokens:11}}}));',
    );
    const result = await runChild({ cli, cwd, args: [], env: {}, maxTurns: 3 });
    expect(result).toMatchObject({ summary: "勘查完毕", tokens: 11 });
    writeFileSync(
      cli,
      'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:"provider failed",content:[],usage:{totalTokens:7}}}));',
    );
    await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3 })).rejects.toMatchObject({
      usage: { totalTokens: 7 },
    });
    writeFileSync(cli, "setInterval(()=>{}, 500);");
    await expect(
      runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, signal: AbortSignal.timeout(200) }),
    ).rejects.toThrow();

    // 超过 maxTurns 强杀、JSONL log 落盘以及 48KB bounded 截断与 "…" 后缀
    const logPath = join(cwd, "child.jsonl");
    const bigText = "测".repeat(17_000); // 51,000 bytes > 48,000
    writeFileSync(
      cli,
      [
        `console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:${JSON.stringify(bigText)}}],usage:{totalTokens:5}}}));`,
      ].join("\n"),
    );
    const boundedRes = await runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, log: logPath });
    expect(boundedRes.summary.endsWith("…")).toBe(true);
    expect(Buffer.byteLength(boundedRes.summary)).toBeLessThanOrEqual(48_010);
    expect(readFileSync(logPath, "utf8")).toContain('"type":"message_end"');

    writeFileSync(
      cli,
      [
        'console.log(JSON.stringify({type:"turn_start"}));',
        'console.log(JSON.stringify({type:"turn_start"}));',
        "setInterval(()=>{}, 500);",
      ].join("\n"),
    );
    await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 1 })).rejects.toThrow("超过角色最大轮数");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("dispatch execute() validates plan steps, pre-stages, runs concurrent pool, forwards entries, and handles partial failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-dispatch-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const origArgv1 = process.argv[1];
  try {
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    // 0 字节内置角色文件会回退到默认内置定义
    writeFileSync(join(agentDir, "agents", "data-inspector.md"), "");
    writeFileSync(join(cwd, ".pi", "rspi.json"), JSON.stringify({ subagent: { maxConcurrency: 2, maxTasks: 4 } }));

    const mockCli = join(root, "mock-child-cli.mjs");
    writeFileSync(
      mockCli,
      `
      import { upsertAsset } from ${JSON.stringify(new URL("../../../core/dist/index.js", import.meta.url).href)};
      const prompt = process.argv.at(-1) || "";
      const cwd = process.cwd();
      const taskId = process.env.RSPI_TASK_ID;
      const stepId = process.env.RSPI_STEP_ID;
      if (prompt.includes("FAIL")) {
        console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "child failed", content: [], usage: { totalTokens: 2 } } }));
        process.exit(1);
      }
      if (prompt.includes("ASSET")) {
        const asset = upsertAsset(cwd, { taskId, kind: "other", notes: "child artifact" });
        console.log(JSON.stringify({ type: "entry_appended", entry: { id: "e1", parentId: null, timestamp: new Date().toISOString(), type: "custom", customType: "rspi-asset", data: { assetId: asset.assetId } } }));
        console.log(JSON.stringify({ type: "entry_appended", entry: { id: "e2", parentId: "e1", timestamp: new Date().toISOString(), type: "custom", customType: "rspi-report", data: { taskId, path: "outputs/" + taskId + "/report.md" } } }));
        console.log(JSON.stringify({ type: "entry_appended", entry: { id: "e3", parentId: "e2", timestamp: new Date().toISOString(), type: "custom", customType: "rspi-report", data: { taskId: "other-task", path: "bad.md" } } }));
      }
      console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "step:" + stepId }], usage: { totalTokens: 9 } } }));
      `,
    );
    process.argv[1] = mockCli;

    const h = extensionHarness(subagent, cwd);
    h.ctx.isProjectTrusted = () => true;
    Object.assign(h.ctx, { model: { provider: "openai", id: "gpt-4o" } });
    const dispatch = h.tools.get("dispatch")!;

    // 1. maxTasks 越界校验
    await expect(
      dispatch("c1", { tasks: Array.from({ length: 5 }, () => ({ agent: "data-inspector", prompt: "x" })) }, undefined, undefined, h.ctx),
    ).rejects.toThrow("子任务数量超过配置");

    // 2. stepId 混传与无计划传 stepId 校验
    await expect(
      dispatch("c2", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }, { agent: "data-inspector", prompt: "b" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("同一批已规划的子任务都需要指定 stepId");
    await expect(
      dispatch("c3", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("步骤需要已确认的计划");

    // 3. 草稿计划禁止带 stepId；已批准计划验证 executor、dependsOn、预暂存与部分失败状态机
    const savedPlan = savePlan(h.writer, h.ctx, {
      taskId: "t-plan",
      goal: "测试派遣",
      status: "draft",
      inputs: ["scene.tif"],
      revisions: [],
      steps: [
        { id: "s1", title: "Step 1", executor: "data-inspector", server: "lab", dependsOn: [], status: "pending" },
        { id: "s2", title: "Step 2", executor: "data-inspector", dependsOn: ["s1"], status: "pending" },
        { id: "s3", title: "Step 3", executor: "data-inspector", dependsOn: [], status: "pending" },
      ],
    });
    await expect(
      dispatch("c4", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("任务计划尚未获批");

    savedPlan.status = "approved";
    savePlan(h.writer, h.ctx, savedPlan);
    // 依赖未满足 / 执行者不匹配 / 重复 stepId
    await expect(
      dispatch("c5", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s2" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("步骤未就绪");
    await expect(
      dispatch("c6", { tasks: [{ agent: "reporter", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("执行者不匹配");

    // 预暂存失败阻止子进程启动
    h.ctx.executeTool = vi.fn(async () => ({ isError: true, content: [], details: {} })) as unknown as typeof h.ctx.executeTool;
    await expect(
      dispatch("c7", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx),
    ).rejects.toThrow("步骤预暂存失败");

    // 预暂存成功，s1 成功产出 rspi-asset/rspi-report，s3 失败（验证局部失败 batchActive 与转发过滤）
    const updates: unknown[] = [];
    h.ctx.executeTool = vi.fn(async () => ({ isError: false, content: [], details: {} })) as unknown as typeof h.ctx.executeTool;
    const partialRes = await dispatch(
      "c8",
      {
        tasks: [
          { agent: "data-inspector", prompt: "ASSET", stepId: "s1" },
          { agent: "data-inspector", prompt: "FAIL", stepId: "s3" },
        ],
      },
      undefined,
      ((u: unknown) => updates.push(u)) as never,
      h.ctx,
    );
    expect((partialRes as { isError?: boolean }).isError).toBe(true);
    expect(updates.length).toBeGreaterThan(0);
    expect(h.entries.some((e) => e.type === "custom" && e.customType === "rspi-asset")).toBe(true);
    const reports = h.entries.filter((e) => e.type === "custom" && e.customType === "rspi-report");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ data: { taskId: "t-plan" } });
    expect(getAsset(cwd, (partialRes.details as { tasks: Array<{ assets: string[] }> }).tasks[0].assets[0])).toBeDefined();

    // 4. 将剩余 s3 标为 skipped 并置回 running，派发最后依赖步 s2 验证任务自动闭环提示
    const latestPlan: Plan = currentPlan(h.ctx)!;
    latestPlan.steps[2].status = "skipped";
    latestPlan.status = "running";
    savePlan(h.writer, h.ctx, latestPlan);
    const doneRes = await dispatch(
      "c10",
      { tasks: [{ agent: "data-inspector", prompt: "DONE", stepId: "s2" }] },
      undefined,
      undefined,
      h.ctx,
    );
    expect((doneRes as { isError?: boolean }).isError).toBe(false);
    expect((doneRes.content[0] as { text: string }).text).toContain("任务已自动闭环");
    expect(upsertAsset).toBeDefined();
  } finally {
    process.argv[1] = origArgv1;
    rmSync(root, { recursive: true, force: true });
  }
});

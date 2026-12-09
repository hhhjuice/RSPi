import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAsset } from "@rspi/core";
import { currentPlan, savePlan } from "@rspi/core/tasks";
import type { Plan } from "@rspi/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import subagent, { boundedText, runChild, SubagentWorkerPool } from "./index.js";

const tmp = makeTempDirs(), origArgv1 = process.argv[1];
afterEach(() => { process.argv[1] = origArgv1; vi.unstubAllEnvs(); tmp.clean(); });

test("blocks dispatch in children, injects trust-gated roles into rspi_subagents, and truncates CJK safely without U+FFFD", async () => {
  vi.stubEnv("RSPI_SUBAGENT", "1");
  expect(extensionHarness(subagent, "/tmp").tools.has("dispatch")).toBe(false);
  vi.unstubAllEnvs();

  const cut = boundedText("测".repeat(17_000));
  expect(cut.endsWith("…")).toBe(true);
  expect(cut.includes("\uFFFD")).toBe(false);
  expect(Buffer.byteLength(cut, "utf8")).toBeLessThanOrEqual(48_003);

  const root = tmp.create("rspi-sub-prompt-"), agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(join(agentDir, "agents"), { recursive: true }); mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  writeFileSync(join(agentDir, "agents", "global-helper.md"), "---\nname: global-helper\ndescription: Global spectral\ntools: read,geo_* # ok\nmaxTurns: 14\n---\nHelp.\n");
  writeFileSync(join(cwd, ".pi", "agents", "project-only.md"), "---\nname: project-only\ndescription: Project role\ntools: read,geo_view\nmaxTurns: 9\n---\nProject.\n");
  writeFileSync(join(cwd, ".pi", "agents", "data-inspector.md"), "---\nname: data-inspector\ndescription: Overridden inspector\ntools: read\nmaxTurns: 6\n---\nOverride.\n");

  const h = extensionHarness(subagent, cwd), untrusted: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: untrusted } });
  expect(untrusted.rspi_subagents).toContain("global-helper: Global spectral (tools: read,geo_*; maxTurns: 14)");
  expect(untrusted.rspi_subagents).not.toContain("project-only");
  expect(untrusted.rspi_subagents).not.toContain("Overridden inspector");

  h.ctx.isProjectTrusted = () => true;
  const trusted: Record<string, string> = {};
  await h.emit("before_agent_start", { systemPromptOptions: { sections: trusted } });
  expect(trusted.rspi_subagents).toContain("project-only");
  expect(trusted.rspi_subagents).toContain("Overridden inspector");
});

test("runChild tracks stream/usage/log, enforces maxTurns/abort/idleTimeout, and terminates detached process trees", async () => {
  const cwd = tmp.create("rspi-child-"), cli = join(cwd, "child.mjs"), log = join(cwd, "child.jsonl");
  writeFileSync(cli, 'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"勘查完毕"}],usage:{input:8,output:3,totalTokens:11}}}));');
  expect(await runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, log })).toMatchObject({ summary: "勘查完毕", tokens: 11 });
  expect(readFileSync(log, "utf8")).toContain('"message_end"');

  writeFileSync(cli, 'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:"provider failed",content:[],usage:{totalTokens:7}}}));');
  await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3 })).rejects.toMatchObject({ usage: { totalTokens: 7 } });

  writeFileSync(cli, "setInterval(()=>{}, 500);");
  await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, signal: AbortSignal.timeout(150) })).rejects.toThrow(/中止/);
  await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, idleTimeoutMs: 150 })).rejects.toThrow(/空闲超时/);

  writeFileSync(cli, 'console.log(JSON.stringify({type:"turn_start"}));console.log(JSON.stringify({type:"turn_start"}));setInterval(()=>{},500);');
  await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 1 })).rejects.toThrow("超过角色最大轮数");
});

test("dispatch validates plan steps, runs concurrent pool, forwards entries, and closes implicit/explicit tasks", async () => {
  const root = tmp.create("rspi-dispatch-"), agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(join(agentDir, "agents"), { recursive: true }); mkdirSync(join(cwd, ".pi"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  writeFileSync(join(agentDir, "agents", "data-inspector.md"), "");
  writeFileSync(join(cwd, ".pi", "rspi.json"), JSON.stringify({ subagent: { maxConcurrency: 2, maxTasks: 4 } }));

  const mockCli = join(root, "mock-child-cli.mjs");
  writeFileSync(mockCli, `import{upsertAsset}from${JSON.stringify(new URL("../../../core/dist/index.js", import.meta.url).href)};const p=process.argv.at(-1)||"",id=process.env.RSPI_TASK_ID,sid=process.env.RSPI_STEP_ID;if(p.includes("FAIL")){console.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:"child failed",content:[],usage:{totalTokens:2}}}));process.exit(1);}if(p.includes("ASSET")){const a=upsertAsset(process.cwd(),{taskId:id,kind:"other",notes:"c"});console.log(JSON.stringify({type:"entry_appended",entry:{id:"e1",parentId:null,timestamp:new Date().toISOString(),type:"custom",customType:"rspi-asset",data:{assetId:a.assetId}}}));console.log(JSON.stringify({type:"entry_appended",entry:{id:"e2",parentId:"e1",timestamp:new Date().toISOString(),type:"custom",customType:"rspi-report",data:{taskId:id,path:"outputs/"+id+"/report.md"}}}));console.log(JSON.stringify({type:"entry_appended",entry:{id:"e3",parentId:"e2",timestamp:new Date().toISOString(),type:"custom",customType:"rspi-report",data:{taskId:"other",path:"bad.md"}}}));}console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"step:"+sid}],usage:{totalTokens:9}}}));`);
  process.argv[1] = mockCli;

  const h = extensionHarness(subagent, cwd); h.ctx.isProjectTrusted = () => true;
  Object.assign(h.ctx, { model: { provider: "openai", id: "gpt-4o" } });
  const dispatch = h.tools.get("dispatch")!;

  await expect(dispatch("c1", { tasks: Array.from({ length: 5 }, () => ({ agent: "data-inspector", prompt: "x" })) }, undefined, undefined, h.ctx)).rejects.toThrow("子任务数量超过配置");
  await expect(dispatch("c2", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }, { agent: "data-inspector", prompt: "b" }] }, undefined, undefined, h.ctx)).rejects.toThrow("同一批已规划的子任务都需要指定 stepId");
  await expect(dispatch("c3", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx)).rejects.toThrow("步骤需要已确认的计划");

  const plan = savePlan(h.writer, h.ctx, { taskId: "t-plan", goal: "派遣", status: "draft", inputs: ["scene.tif"], revisions: [], steps: [
    { id: "s1", title: "S1", executor: "data-inspector", dependsOn: [], status: "pending" },
    { id: "s2", title: "S2", executor: "data-inspector", dependsOn: ["s1"], status: "pending" },
    { id: "s3", title: "S3", executor: "data-inspector", dependsOn: [], status: "pending" },
  ] });
  await expect(dispatch("c4", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx)).rejects.toThrow("任务计划尚未获批");
  plan.status = "approved"; savePlan(h.writer, h.ctx, plan);
  await expect(dispatch("c5", { tasks: [{ agent: "data-inspector", prompt: "a", stepId: "s2" }] }, undefined, undefined, h.ctx)).rejects.toThrow("步骤未就绪");
  await expect(dispatch("c6", { tasks: [{ agent: "reporter", prompt: "a", stepId: "s1" }] }, undefined, undefined, h.ctx)).rejects.toThrow("执行者不匹配");

  const updates: unknown[] = [];
  const partial = await dispatch("c8", { tasks: [{ agent: "data-inspector", prompt: "ASSET", stepId: "s1" }, { agent: "data-inspector", prompt: "FAIL", stepId: "s3" }] }, undefined, ((u: unknown) => updates.push(u)) as never, h.ctx);
  expect((partial as { isError?: boolean }).isError).toBe(true);
  expect(updates.length).toBeGreaterThan(0);
  expect(h.entries.filter((e) => e.type === "custom" && e.customType === "rspi-report")).toHaveLength(1);
  expect(getAsset(cwd, (partial.details as { tasks: Array<{ assets: string[] }> }).tasks[0].assets[0])).toBeDefined();

  const latest: Plan = currentPlan(h.ctx)!; latest.steps[2].status = "skipped"; latest.status = "running"; savePlan(h.writer, h.ctx, latest);
  const done = await dispatch("c10", { tasks: [{ agent: "data-inspector", prompt: "DONE", stepId: "s2" }] }, undefined, undefined, h.ctx);
  expect((done as { isError?: boolean }).isError).toBe(false);
  expect((done.content[0] as { text: string }).text).toContain("任务已自动闭环");
});

test("SubagentWorkerPool reuses a warm Pi 1.6.1 AgentSession worker with role/tool/stepDir isolation", async () => {
  const cli = fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url));
  const root = tmp.create("rspi-warm-pool-"), agentDir = join(root, "agent"), cwd = join(root, "ws");
  mkdirSync(agentDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
  const pool = new SubagentWorkerPool(60_000);
  try {
    expect(SubagentWorkerPool.canUseWarmPool(cli)).toBe(true);
    const r1 = await pool.run(cli, { cwd, agentDir, trusted: true, taskId: "t1", stepId: "s1", stepDir: "outputs/t1/steps/s1", tools: ["read", "geo_inspect"], rolePrompt: "Inspect role", prompt: "hi", maxTurns: 3, probeOnly: true }, {});
    const p1 = JSON.parse(r1.summary) as { tools: string[]; stepDir: string; append: string[] };
    expect(p1.tools).toContain("geo_inspect"); expect(p1.tools).not.toContain("dispatch"); expect(p1.tools).not.toContain("report_write");
    expect(p1.stepDir).toBe("outputs/t1/steps/s1"); expect(p1.append).toContain("Inspect role");

    const r2 = await pool.run(cli, { cwd, agentDir, trusted: false, taskId: "t2", stepId: "s2", stepDir: "outputs/t2/steps/s2", tools: ["read", "report_write"], rolePrompt: "Report role", prompt: "hi", maxTurns: 3, probeOnly: true }, {});
    const p2 = JSON.parse(r2.summary) as { tools: string[]; stepDir: string; append: string[] };
    expect(p2.tools).toContain("report_write"); expect(p2.tools).not.toContain("geo_inspect"); expect(p2.tools).not.toContain("dispatch");
    expect(p2.stepDir).toBe("outputs/t2/steps/s2"); expect(p2.append).toContain("Report role");
  } finally { pool.close(); }
}, 20_000);

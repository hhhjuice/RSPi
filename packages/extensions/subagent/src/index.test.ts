import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAsset } from "@rspi/core";
import { currentPlan, savePlan } from "@rspi/core/tasks";
import type { Plan } from "@rspi/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import subagent, { boundedText, listAvailableRoles, runChild, SubagentWorkerPool } from "./index.js";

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

test("SubagentWorkerPool rejects immediately on startup exit/abort, drains heavy stderr, and runs full non-probeOnly session with shutdown & model validation", async () => {
  const root = tmp.create("rspi-warm-hardening-"), agentDir = join(root, "agent"), cwd = join(root, "ws");
  mkdirSync(agentDir, { recursive: true }); mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });

  // 1. Startup abnormal exit rejects promptly instead of hanging
  const crashCli = join(root, "crash-worker.mjs");
  writeFileSync(crashCli, 'process.stderr.write("worker boot crash\\n"); process.exit(2);');
  const pool1 = new SubagentWorkerPool(60_000);
  try {
    await expect(pool1.run(crashCli, { cwd, agentDir, trusted: false, taskId: "t1", stepId: "s1", stepDir: "outputs/t1/steps/s1", tools: ["read"], rolePrompt: "R", prompt: "hi", maxTurns: 2 }, {})).rejects.toThrow(/worker boot crash|启动失败/);
  } finally { pool1.close(); }

  // 2. Startup abort via signal rejects cleanly
  const hangCli = join(root, "hang-worker.mjs");
  writeFileSync(hangCli, "setInterval(() => {}, 1000);");
  const pool2 = new SubagentWorkerPool(60_000);
  try {
    await expect(pool2.run(hangCli, { cwd, agentDir, trusted: false, taskId: "t1", stepId: "s1", stepDir: "outputs/t1/steps/s1", tools: ["read"], rolePrompt: "R", prompt: "hi", maxTurns: 2 }, { signal: AbortSignal.timeout(150) })).rejects.toThrow(/中止/);
  } finally { pool2.close(); }

  // 3. Heavy stderr (>128 KiB) never blocks worker pipe
  const noisyCli = join(root, "noisy-worker.mjs");
  writeFileSync(noisyCli, `import{createInterface}from"node:readline";process.stdout.write('{"type":"rspi_worker_ready"}\\n');for await(const l of createInterface({input:process.stdin})){if(!l.trim())continue;process.stderr.write("x".repeat(200_000)+"\\n");process.stdout.write(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"noisy-ok"}],usage:{totalTokens:3}}})+"\\n");process.stdout.write('{"type":"rspi_worker_done","ok":true}\\n');}`);
  const pool3 = new SubagentWorkerPool(60_000);
  try {
    const res = await pool3.run(noisyCli, { cwd, agentDir, trusted: false, taskId: "t1", stepId: "s1", stepDir: "outputs/t1/steps/s1", tools: ["read"], rolePrompt: "R", prompt: "hi", maxTurns: 2 }, {});
    expect(res.summary).toBe("noisy-ok");
  } finally { pool3.close(); }

  // 4. Real non-probeOnly execution against local OpenAI-compatible mock server:
  //    verifies stdout takeover (console.log isolation), message_update omission, :thinkingLevel parsing,
  //    invalid model rejection, and session_shutdown emission before rspi_worker_done
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: { role: "assistant", content: "真实" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: { content: "分析完成" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      mocklocal: {
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: "test-key",
        api: "openai-completions",
        models: [{ id: "test-model", name: "Test Model", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
      },
    },
  }));
  const shutdownMarker = join(root, "shutdown.marker");
  const startMarker = join(root, "start.marker");
  writeFileSync(join(cwd, ".pi", "extensions", "probe.ts"), `import{writeFileSync}from"node:fs";export default function(pi){pi.on("session_start",()=>{writeFileSync(${JSON.stringify(startMarker)},"started");console.log("STDOUT_NOISE_SHOULD_GO_TO_STDERR");});pi.on("session_shutdown",()=>{writeFileSync(${JSON.stringify(shutdownMarker)},"closed");});}`);

  const cli = fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url));
  const log = join(root, "real-warm.jsonl");
  const pool4 = new SubagentWorkerPool(60_000);
  try {
    // Thinking level suffix parsed via resolveCliModel
    const probe = await pool4.run(cli, { cwd, agentDir, trusted: true, taskId: "t-p", stepId: "s-p", stepDir: "outputs/t-p/steps/s-p", tools: ["read"], model: "mocklocal/test-model:high", rolePrompt: "Probe", prompt: "hi", maxTurns: 2, probeOnly: true }, {});
    expect(JSON.parse(probe.summary)).toMatchObject({ model: "mocklocal/test-model", thinkingLevel: "high" });

    // Real prompt execution (probeOnly=false)
    const real = await pool4.run(cli, { cwd, agentDir, trusted: true, taskId: "t-r", stepId: "s-r", stepDir: "outputs/t-r/steps/s-r", tools: ["read"], model: "mocklocal/test-model:high", rolePrompt: "Analyst", prompt: "请分析", maxTurns: 3 }, { log });
    expect(real.summary).toContain("真实分析完成");
    expect(existsSync(startMarker)).toBe(true);
    expect(existsSync(shutdownMarker)).toBe(true);
    expect(readFileSync(shutdownMarker, "utf8")).toBe("closed");
    const logLines = readFileSync(log, "utf8").trim().split("\n");
    expect(logLines.some((l) => l.includes("STDOUT_NOISE_SHOULD_GO_TO_STDERR"))).toBe(false);
    const parsedTypes = logLines.map((l) => (JSON.parse(l) as { type: string }).type);
    expect(parsedTypes).toContain("message_end");
    expect(parsedTypes).not.toContain("message_update");

    // Explicit invalid model fails loudly instead of silently falling back
    await expect(pool4.run(cli, { cwd, agentDir, trusted: true, taskId: "t-bad", stepId: "s-bad", stepDir: "outputs/t-bad/steps/s-bad", tools: ["read"], model: "unknown-provider/nonexistent-model", rolePrompt: "Analyst", prompt: "hi", maxTurns: 2 }, {})).rejects.toThrow(/not found|Unknown provider/i);
  } finally {
    pool4.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
}, 25_000);

test("runChild kills surviving grandchild holding stdio after leader exits, and listAvailableRoles reflects in-place edits immediately", async () => {
  // 1. Grandchild cleanup when leader exits early leaving stdio held open
  if (process.platform !== "win32") {
    const cwd = tmp.create("rspi-grandchild-"), cli = join(cwd, "leader.mjs"), pidFile = join(cwd, "gc.pid");
    writeFileSync(cli, `import{spawn}from"node:child_process";import{writeFileSync}from"node:fs";const gc=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});writeFileSync(${JSON.stringify(pidFile)},String(gc.pid));process.exit(0);`);
    await expect(runChild({ cli, cwd, args: [], env: {}, maxTurns: 3, idleTimeoutMs: 200 })).rejects.toThrow(/空闲超时/);
    const gcPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(gcPid).toBeGreaterThan(0);
    expect(() => process.kill(gcPid, 0)).toThrow();
  }

  // 2. listAvailableRoles detects in-place modification of existing role .md files
  const root = tmp.create("rspi-role-cache-"), agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(join(agentDir, "agents"), { recursive: true }); mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const roleFile = join(cwd, ".pi", "agents", "custom-role.md");
  writeFileSync(roleFile, "---\nname: custom-role\ndescription: First version\ntools: read\nmaxTurns: 5\n---\nV1.\n");
  expect(listAvailableRoles(cwd, true).find((r) => r.name === "custom-role")).toMatchObject({ description: "First version", tools: ["read"], maxTurns: 5 });

  writeFileSync(roleFile, "---\nname: custom-role\ndescription: Updated in-place version\ntools: read,geo_inspect\nmaxTurns: 12\n---\nV2.\n");
  expect(listAvailableRoles(cwd, true).find((r) => r.name === "custom-role")).toMatchObject({ description: "Updated in-place version", tools: ["read", "geo_inspect"], maxTurns: 12 });
});

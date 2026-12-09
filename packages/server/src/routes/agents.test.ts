import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsRoutes } from "./settings.js";

let agentDir: string, cwd: string, trusted: boolean, configChanges: Array<{ section: string; projectId?: string }>;
let app: ReturnType<typeof settingsRoutes>;
const req = (path: string, method = "GET", body?: unknown) =>
  app.request(path, { method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });

beforeEach(async () => {
  agentDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-agents-")));
  cwd = join(agentDir, "project"); const cliPath = join(agentDir, "cli-dist", "bin.js");
  await mkdir(join(cwd, ".pi"), { recursive: true }); await mkdir(join(agentDir, "cli-dist", "agents"), { recursive: true });
  await writeFile(join(agentDir, "cli-dist", "SYSTEM.md"), "Default RSPi prompt.\n");
  for (const [n, d, t, m, b] of [
    ["data-inspector", "Default inspector", "read,geo_inspect", 16, "Inspect defaults."],
    ["rs-analyst", "Default analyst", "read,geo_*,mcp__*", 30, "Analyze defaults."],
    ["reporter", "Default reporter", "read,report_write", 12, "Report defaults."],
  ] as const) await writeFile(join(agentDir, "cli-dist", "agents", `${n}.md`), `---\nname: ${n}\ndescription: ${d}\ntools: ${t}\nmaxTurns: ${m}\n---\n${b}\n`);
  trusted = true; configChanges = [];
  app = settingsRoutes({
    agentDir, cwd: agentDir, cliPath,
    resolveProject: async (id) => { if (id !== "p1") throw new HTTPException(404, { message: "项目不存在" }); return { rootPath: cwd, trusted }; },
    projectTrusted: () => trusted, onConfigChanged: (section, projectId) => configChanges.push({ section, projectId }),
  });
});
afterEach(async () => { await rm(agentDir, { recursive: true, force: true }); });

describe("agent settings, subagents, and tools catalog API", () => {
  it("reads defaults, validates updates, preserves rspi.json keys, manages SYSTEM.md lifecycle, and maps FS errors", async () => {
    const rspiPath = join(agentDir, "rspi.json"), sysPath = join(agentDir, "SYSTEM.md");
    await writeFile(rspiPath, JSON.stringify({ map: { tiandituStyle: "vec", tiandituToken: "keep" }, permissions: { rules: [{ tool: "write", action: "ask" }], bashAllowlist: ["ls"] } }));
    expect(await (await req("/api/settings/agent")).json()).toEqual({ roles: { vision: null }, subagent: { maxConcurrency: 4 }, language: "zh-CN", memory: { reflectOnSessionEnd: false }, systemPrompt: "Default RSPi prompt.\n", systemPromptCustomized: false });
    expect((await req("/api/settings/agent/prompt/reset", "POST")).status).toBe(200);

    for (const bad of [{ roles: { title: "a/b" } }, { roles: { compaction: "a/b" } }, { subagent: { maxTasks: 5, maxConcurrency: 4 } }, { subagent: { maxConcurrency: 5 } }, { imageBudget: { keep: 4 } }, { appendSystemPrompt: "x" }, { systemPrompt: 123 }]) {
      expect((await req("/api/settings/agent", "PUT", bad)).status).toBe(400);
    }

    const saved = await (await req("/api/settings/agent", "PUT", { roles: { vision: "openai/gpt-4o" }, subagent: { maxConcurrency: 2 }, language: "English", memory: { reflectOnSessionEnd: true }, systemPrompt: "Custom RSPi prompt." })).json();
    expect(saved).toEqual({ roles: { vision: "openai/gpt-4o" }, subagent: { maxConcurrency: 2 }, language: "English", memory: { reflectOnSessionEnd: true }, systemPrompt: "Custom RSPi prompt.\n", systemPromptCustomized: true });
    expect(await readFile(sysPath, "utf8")).toBe("Custom RSPi prompt.\n");
    expect(JSON.parse(await readFile(rspiPath, "utf8"))).toMatchObject({ map: { tiandituToken: "keep" }, permissions: { bashAllowlist: ["ls"] } });

    // Matching builtin (CRLF / BOM+CR) or whitespace deletes SYSTEM.md
    for (const resetPrompt of ["  Default RSPi prompt.\r\n  ", "\uFEFFDefault RSPi prompt.\r", "   \n\t "]) {
      await req("/api/settings/agent", "PUT", { systemPrompt: "Temp custom" });
      expect(await (await req("/api/settings/agent", "PUT", { systemPrompt: resetPrompt })).json()).toMatchObject({ systemPrompt: "Default RSPi prompt.\n", systemPromptCustomized: false });
      await expect(readFile(sysPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    }
    await req("/api/settings/agent", "PUT", { systemPrompt: "To reset", roles: { vision: null } });
    expect(await (await req("/api/settings/agent")).json()).toMatchObject({ roles: { vision: null }, systemPromptCustomized: true });
    expect(await (await req("/api/settings/agent/prompt/reset", "POST")).json()).toMatchObject({ systemPromptCustomized: false });
    await expect(readFile(sysPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(configChanges.length).toBeGreaterThanOrEqual(6);

    await mkdir(sysPath);
    expect((await req("/api/settings/agent")).status).toBe(409);
    expect([403, 409]).toContain((await req("/api/settings/agent/prompt/reset", "POST")).status);
  });

  it("supports builtin/global/project subagent CRUD, reset, trust/symlink guards, and trust-scoped tools catalog", async () => {
    const init = await (await req("/api/settings/subagents?projectId=p1")).json() as { canWriteProject: boolean; roles: Array<{ name: string }> };
    expect(init.canWriteProject).toBe(true); expect(init.roles.map((r) => r.name)).toEqual(["data-inspector", "reporter", "rs-analyst"]);

    expect(await (await req("/api/settings/subagents/data-inspector", "PUT", { scope: "global", description: "Custom", tools: ["read", "geo_inspect", "geo_view"], model: "openai/gpt-4.1", maxTurns: 20, prompt: "Steps." })).json()).toMatchObject({ customized: true, deletable: false, model: "openai/gpt-4.1" });
    expect((await req("/api/settings/subagents/data-inspector?scope=global", "DELETE")).status).toBe(400);
    expect(await (await req("/api/settings/subagents/data-inspector/reset", "POST")).json()).toMatchObject({ customized: false, description: "Default inspector", maxTurns: 16 });

    expect((await req("/api/settings/subagents", "POST", { scope: "global", name: "sar-helper", description: "SAR", tools: ["read", "geo_*"], maxTurns: 18, prompt: "Inspect SAR." })).status).toBe(201);
    expect((await req("/api/settings/subagents", "POST", { scope: "project", projectId: "p1", name: "data-inspector", description: "Proj override", tools: ["read", "geo_view"], maxTurns: 10, prompt: "Proj." })).status).toBe(201);
    const listed = await (await req("/api/settings/subagents?projectId=p1")).json() as { roles: Array<{ scope: string; name: string; deletable?: boolean; overriddenByProject?: boolean }> };
    expect(listed.roles.find((r) => r.scope === "project" && r.name === "data-inspector")).toMatchObject({ deletable: true });
    expect(listed.roles.find((r) => r.scope === "global" && r.name === "data-inspector")).toMatchObject({ overriddenByProject: true });
    expect((await req("/api/settings/subagents/data-inspector?scope=project&projectId=p1", "DELETE")).status).toBe(204);
    expect((await req("/api/settings/subagents/sar-helper?scope=global", "DELETE")).status).toBe(204);

    trusted = false;
    expect((await req("/api/settings/subagents", "POST", { scope: "project", projectId: "p1", name: "blocked", description: "B", tools: ["read"], maxTurns: 8, prompt: "No." })).status).toBe(403);
    trusted = true;
    const outside = join(agentDir, "outside-agents"); await mkdir(outside, { recursive: true });
    await rm(join(cwd, ".pi", "agents"), { recursive: true, force: true }); await symlink(outside, join(cwd, ".pi", "agents"));
    expect((await req("/api/settings/subagents?projectId=p1")).status).toBe(403);

    await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "global-srv": { command: "echo" } } }));
    await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "proj-srv": { command: "echo" } } }));
    trusted = false;
    const uTools = ((await (await req("/api/settings/tools?projectId=p1")).json()) as { tools: Array<{ id: string }> }).tools.map((t) => t.id);
    expect(uTools).toContain("geo_inspect"); expect(uTools).toContain("mcp__global_srv__*"); expect(uTools).not.toContain("mcp__proj_srv__*");
    trusted = true;
    const tTools = ((await (await req("/api/settings/tools?projectId=p1")).json()) as { tools: Array<{ id: string }> }).tools.map((t) => t.id);
    expect(tTools).toContain("mcp__global_srv__*"); expect(tTools).toContain("mcp__proj_srv__*");
  });
});

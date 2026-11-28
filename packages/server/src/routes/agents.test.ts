import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceChange } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsRoutes } from "./settings.js";

let agentDir: string;
let cwd: string;
let cliPath: string;
let changes: Array<{ change: WorkspaceChange; projectId?: string }>;
let configChanges: Array<{ section: string; projectId?: string }>;
let trusted: boolean;
let app: ReturnType<typeof settingsRoutes>;

beforeEach(async () => {
  agentDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-agents-")));
  cwd = join(agentDir, "project");
  cliPath = join(agentDir, "cli-dist", "bin.js");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(join(agentDir, "cli-dist", "agents"), { recursive: true });
  await writeFile(join(agentDir, "cli-dist", "APPEND_SYSTEM.md"), "Default RSPi prompt.\n");
  await writeFile(
    join(agentDir, "cli-dist", "agents", "data-inspector.md"),
    "---\nname: data-inspector\ndescription: Default inspector\ntools: read,geo_inspect\nmaxTurns: 16\n---\nInspect defaults.\n",
  );
  await writeFile(
    join(agentDir, "cli-dist", "agents", "rs-analyst.md"),
    "---\nname: rs-analyst\ndescription: Default analyst\ntools: read,geo_*,mcp__*\nmaxTurns: 30\n---\nAnalyze defaults.\n",
  );
  await writeFile(
    join(agentDir, "cli-dist", "agents", "reporter.md"),
    "---\nname: reporter\ndescription: Default reporter\ntools: read,report_write\nmaxTurns: 12\n---\nReport defaults.\n",
  );
  changes = [];
  configChanges = [];
  trusted = true;
  app = settingsRoutes({
    agentDir,
    cwd: agentDir,
    cliPath,
    resolveProject: async (id) => {
      if (id !== "p1") throw new HTTPException(404, { message: "项目不存在" });
      return { rootPath: cwd, trusted };
    },
    projectTrusted: () => trusted,
    notify: (change, projectId) => changes.push({ change, projectId }),
    onConfigChanged: (section, projectId) => configChanges.push({ section, projectId }),
  });
});

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

describe("agent settings API", () => {
  it("reads defaults, validates updates, preserves unrelated global rspi.json fields, and resets APPEND_SYSTEM.md", async () => {
    const rspiPath = join(agentDir, "rspi.json");
    await writeFile(
      rspiPath,
      JSON.stringify({
        map: { tiandituStyle: "vec", tiandituToken: "keep-token" },
        permissions: { rules: [{ tool: "write", action: "ask" }], bashAllowlist: ["ls"], uploadConfirmBytes: 10 },
      }),
    );

    const initial = await (await app.request("/api/settings/agent")).json();
    expect(initial).toEqual({
      roles: { vision: null },
      subagent: { maxConcurrency: 4 },
      language: "zh-CN",
      memory: { reflectOnSessionEnd: false },
      appendSystemPrompt: "Default RSPi prompt.\n",
      appendSystemPromptCustomized: false,
    });

    // Reject unexposed / invalid fields (title, compaction, maxTasks, imageBudget, out-of-range concurrency)
    for (const invalidPayload of [
      { roles: { title: "openai/gpt-4.1-mini" } },
      { roles: { compaction: "openai/gpt-4.1-mini" } },
      { subagent: { maxTasks: 5, maxConcurrency: 4 } },
      { subagent: { maxConcurrency: 5 } },
      { imageBudget: { keep: 4, slack: 2 } },
    ]) {
      const bad = await app.request("/api/settings/agent", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(invalidPayload),
      });
      expect(bad.status).toBe(400);
    }

    // Save valid settings + custom prompt
    const savedRes = await app.request("/api/settings/agent", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roles: { vision: "openai/gpt-4o" },
        subagent: { maxConcurrency: 2 },
        language: "English",
        memory: { reflectOnSessionEnd: true },
        appendSystemPrompt: "Custom RSPi prompt.",
      }),
    });
    expect(savedRes.status).toBe(200);
    const saved = await savedRes.json();
    expect(saved).toEqual({
      roles: { vision: "openai/gpt-4o" },
      subagent: { maxConcurrency: 2 },
      language: "English",
      memory: { reflectOnSessionEnd: true },
      appendSystemPrompt: "Custom RSPi prompt.\n",
      appendSystemPromptCustomized: true,
    });

    // Unrelated keys preserved in rspi.json
    const disk = JSON.parse(await readFile(rspiPath, "utf8"));
    expect(disk.map).toEqual({ tiandituStyle: "vec", tiandituToken: "keep-token" });
    expect(disk.permissions.bashAllowlist).toEqual(["ls"]);

    // Clear vision role back to null
    const clearedRes = await app.request("/api/settings/agent", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roles: { vision: null } }),
    });
    expect(clearedRes.status).toBe(200);
    const clearedBody = (await clearedRes.json()) as { roles: Record<string, string | null> };
    expect(clearedBody.roles).toEqual({ vision: null });

    // Reset prompt back to template
    const resetRes = await app.request("/api/settings/agent/prompt/reset", { method: "POST" });
    expect(resetRes.status).toBe(200);
    expect(await resetRes.json()).toMatchObject({
      appendSystemPrompt: "Default RSPi prompt.\n",
      appendSystemPromptCustomized: false,
    });
    expect(configChanges.map((entry) => entry.section)).toEqual(["agents", "agents", "agents"]);
  });
});

describe("subagents API", () => {
  it("lists builtins, supports global and trusted project CRUD, builtin reset, and blocks untrusted writes & symlink escape", async () => {
    const initial = (await (await app.request("/api/settings/subagents?projectId=p1")).json()) as {
      canWriteProject: boolean;
      roles: Array<{ name: string; scope: string }>;
    };
    expect(initial.canWriteProject).toBe(true);
    expect(initial.roles.map((r) => r.name)).toEqual(["data-inspector", "reporter", "rs-analyst"]);

    // Edit global builtin and verify customized flag & reset
    const editBuiltin = await app.request("/api/settings/subagents/data-inspector", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "global",
        description: "Customized inspector",
        tools: ["read", "geo_inspect", "geo_view"],
        model: "openai/gpt-4.1",
        maxTurns: 20,
        prompt: "Custom inspection steps.",
      }),
    });
    expect(editBuiltin.status).toBe(200);
    expect(await editBuiltin.json()).toMatchObject({ customized: true, deletable: false, model: "openai/gpt-4.1" });

    // Deleting global builtin is forbidden (400)
    expect((await app.request("/api/settings/subagents/data-inspector?scope=global", { method: "DELETE" })).status).toBe(400);

    // Reset global builtin restores default
    const resetBuiltin = await app.request("/api/settings/subagents/data-inspector/reset", { method: "POST" });
    expect(resetBuiltin.status).toBe(200);
    expect(await resetBuiltin.json()).toMatchObject({ customized: false, description: "Default inspector", maxTurns: 16 });

    // Create global custom role and project override role
    const createGlobal = await app.request("/api/settings/subagents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "global",
        name: "sar-helper",
        description: "SAR specialist",
        tools: ["read", "geo_*"],
        maxTurns: 18,
        prompt: "Inspect SAR scenes.",
      }),
    });
    expect(createGlobal.status).toBe(201);

    const createProject = await app.request("/api/settings/subagents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "project",
        projectId: "p1",
        name: "data-inspector",
        description: "Project inspector override",
        tools: ["read", "geo_view"],
        maxTurns: 10,
        prompt: "Project override instructions.",
      }),
    });
    expect(createProject.status).toBe(201);

    const listed = (await (await app.request("/api/settings/subagents?projectId=p1")).json()) as {
      roles: Array<{ scope: string; name: string; deletable?: boolean; description?: string; overriddenByProject?: boolean }>;
    };
    const projectOverride = listed.roles.find((r) => r.scope === "project" && r.name === "data-inspector");
    const globalInspector = listed.roles.find((r) => r.scope === "global" && r.name === "data-inspector");
    expect(projectOverride).toMatchObject({ deletable: true, description: "Project inspector override" });
    expect(globalInspector).toMatchObject({ overriddenByProject: true });

    // Delete project override & global custom role
    expect((await app.request("/api/settings/subagents/data-inspector?scope=project&projectId=p1", { method: "DELETE" })).status).toBe(204);
    expect((await app.request("/api/settings/subagents/sar-helper?scope=global", { method: "DELETE" })).status).toBe(204);

    // Untrusted project blocks project creation
    trusted = false;
    const untrustedCreate = await app.request("/api/settings/subagents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "project",
        projectId: "p1",
        name: "blocked-role",
        description: "Blocked",
        tools: ["read"],
        maxTurns: 8,
        prompt: "Should fail.",
      }),
    });
    expect(untrustedCreate.status).toBe(403);

    // Symlink escape in .pi/agents returns 403 when trusted
    trusted = true;
    const outside = join(agentDir, "outside-agents");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "evil.md"), "---\nname: evil\ntools: read\n---\nEscape.\n");
    await rm(join(cwd, ".pi", "agents"), { recursive: true, force: true });
    await symlink(outside, join(cwd, ".pi", "agents"));
    expect((await app.request("/api/settings/subagents?projectId=p1")).status).toBe(403);
  });
});

describe("tools catalog API", () => {
  it("returns static catalog plus trust-scoped mcp wildcard entries", async () => {
    await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "global-srv": { command: "echo" } } }));
    await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { "proj-srv": { command: "echo" } } }));

    trusted = false;
    const untrustedTools = (await (await app.request("/api/settings/tools?projectId=p1")).json()) as {
      tools: Array<{ id: string }>;
    };
    const untrustedIds = untrustedTools.tools.map((t) => t.id);
    expect(untrustedIds).toContain("geo_inspect");
    expect(untrustedIds).toContain("mcp__global_srv__*");
    expect(untrustedIds).not.toContain("mcp__proj_srv__*");

    trusted = true;
    const trustedTools = (await (await app.request("/api/settings/tools?projectId=p1")).json()) as {
      tools: Array<{ id: string }>;
    };
    const trustedIds = trustedTools.tools.map((t) => t.id);
    expect(trustedIds).toContain("mcp__global_srv__*");
    expect(trustedIds).toContain("mcp__proj_srv__*");
  });
});

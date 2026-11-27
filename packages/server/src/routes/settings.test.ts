import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, expect, it } from "vitest";
import { updateJson } from "./json-store.js";
import { settingsRoutes } from "./settings.js";

let agentDir: string;
let cwd: string;
let cliPath: string;
let app: ReturnType<typeof settingsRoutes>;
beforeEach(async () => {
  agentDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-settings-")));
  cwd = join(agentDir, "project");
  cliPath = join(agentDir, "fixture.mjs");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  app = settingsRoutes({ agentDir, cwd, cliPath });
});
afterEach(() => rm(agentDir, { recursive: true, force: true }));

function put(route: string, value: unknown) {
  return app.request("/api/settings/" + route, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
}

function projectSettings(trusted: boolean) {
  return settingsRoutes({
    agentDir, cwd: agentDir, cliPath,
    resolveProject: async id => {
      if (id !== "selected") throw new HTTPException(404, { message: "项目不存在" });
      return { rootPath: cwd, trusted };
    },
  });
}

const globalMcp = () => join(agentDir, "mcp.json");
const projectMcp = () => join(cwd, ".pi", "mcp.json");
const mcpConfig = (mcpServers: Record<string, unknown>) => JSON.stringify({ mcpServers });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

it("reads effective global permissions and validates a complete replacement while preserving other settings", async () => {
  await writeFile(join(cwd, ".pi", "rspi.json"), JSON.stringify({ permissions: { bashAllowlist: ["local"] } }));
  const path = join(agentDir, "rspi.json");
  await writeFile(path, JSON.stringify({ language: "en", permissions: { bashAllowlist: ["global"] } }));
  const effective = await (await app.request("/api/settings/permissions")).json();
  expect(effective).toEqual({ rules: [], bashAllowlist: ["global"], uploadConfirmBytes: 524288000 });
  const replacement = { bashAllowlist: ["ls"], rules: [{ tool: "write", action: "ask" }], uploadConfirmBytes: 0 };
  expect((await put("permissions", { rules: [] })).status).toBe(400);
  expect((await put("permissions", { ...replacement, extra: true })).status).toBe(400);
  expect((await put("permissions", replacement)).status).toBe(200);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ language: "en", permissions: replacement });
});

it("returns MCP offline state even on exit 1 while withholding raw CLI diagnostics, transports and authentication", async () => {
  await writeFile(cliPath, `
    if (process.argv.slice(2).join(" ") !== "mcp list --json" || !process.env.PI_CODING_AGENT_DIR) process.exit(2);
    console.log(JSON.stringify({servers: [{name:"geo",enabled:true,state:"failed",tools:[],authProvider:"secret",transport:"secret",error:"secret"}],errors:["secret"]}));
    process.exitCode=1;
  `);
  const response = await app.request("/api/settings/mcp");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    servers: [{ name: "geo", enabled: true, state: "failed", tools: [] }], errorCount: 1,
  });
});

it("stops an outstanding MCP status subprocess when the backend shuts down", async () => {
  await writeFile(cliPath, `
    import { writeFileSync } from "node:fs";
    process.on("SIGTERM", () => { writeFileSync("stopped", "yes"); process.exit(0); });
    writeFileSync("started", "yes");
    setTimeout(() => console.log('{"servers":[],"errors":[]}'), 1800);
  `);
  const controller = new AbortController();
  const running = settingsRoutes({ agentDir, cliPath, cwd, shutdown: controller.signal });
  const response = running.request("/api/settings/mcp");
  await expect.poll(() => readFile(join(cwd, "started"), "utf8").catch(() => "")).toBe("yes");
  controller.abort();
  expect((await response).status).toBe(503);
  await expect.poll(() => readFile(join(cwd, "stopped"), "utf8").catch(() => "")).toBe("yes");
});

it("toggles an existing MCP server and preserves its command and unrelated configuration", async () => {
  const path = join(agentDir, "mcp.json");
  const server = { command: "test-command", env: { TEST: "secret" } };
  await writeFile(path, JSON.stringify({ autoEnableCodemode: false, mcpServers: { geo: server } }));
  expect((await put("mcp", { name: "geo", enabled: false, command: "new-command" })).status).toBe(400);
  expect((await put("mcp", { name: "missing", enabled: false })).status).toBe(404);
  expect((await put("mcp", { name: "toString", enabled: false })).status).toBe(404);
  expect(await (await put("mcp", { name: "geo", enabled: false })).json()).toEqual({ name: "geo", enabled: false });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    autoEnableCodemode: false, mcpServers: { geo: { ...server, enabled: false } },
  });
});

it.each([true, false])("lists native Pi MCP status using the resolved trust value %s", async (trusted) => {
  const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
  await writeFile(cliPath, `import { main } from ${JSON.stringify(pi)}; await main(process.argv.slice(2));`);
  await writeFile(globalMcp(), mcpConfig({ global: { command: "fixture", enabled: false } }));
  await writeFile(projectMcp(), mcpConfig({ local: { command: "fixture", enabled: false } }));
  const trustPath = join(agentDir, "trust.json");
  if (!trusted) new ProjectTrustStore(agentDir).set(cwd, true);
  const originalTrust = await readFile(trustPath, "utf8").catch(() => null);
  app = projectSettings(trusted);

  const response = await app.request("/api/settings/mcp?projectId=selected");
  expect(response.status).toBe(200);
  const { servers } = await response.json() as { servers: Array<{ name: string; enabled: boolean }> };
  expect(servers.map(({ name, enabled }) => [name, enabled])).toEqual(
    trusted ? [["global", false], ["local", false]] : [["global", false]],
  );
  expect(await readFile(trustPath, "utf8").catch(() => null)).toBe(originalTrust);
});

it.each([
  { trusted: true, local: { command: "project-command" }, target: "project" },
  { trusted: true, local: { exposure: "direct" }, target: "project" },
  { trusted: true, local: null, target: "global" },
  { trusted: false, local: { command: "project-command" }, target: "global" },
])("writes the effective $target definition with trust $trusted and project entry $local", async ({ trusted, local, target }) => {
  const global = { command: "global-command", env: { TEST: "example" } };
  const originalGlobal = mcpConfig({ geo: global });
  const originalProject = mcpConfig(local ? { geo: local } : {});
  await writeFile(globalMcp(), originalGlobal);
  await writeFile(projectMcp(), originalProject);
  const changes: Array<string | undefined> = [];
  app = settingsRoutes({
    agentDir, cwd, cliPath, resolveProject: async () => ({ rootPath: cwd, trusted }),
    notify: (_change, projectId?: string) => changes.push(projectId),
  });

  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(200);
  if (target === "project") {
    expect(await readFile(globalMcp(), "utf8")).toBe(originalGlobal);
    expect(JSON.parse(await readFile(projectMcp(), "utf8"))).toEqual({ mcpServers: { geo: { ...local, enabled: false } } });
    expect(changes).toEqual(["selected"]);
  } else {
    expect(await readFile(projectMcp(), "utf8")).toBe(originalProject);
    expect(JSON.parse(await readFile(globalMcp(), "utf8"))).toEqual({ mcpServers: { geo: { ...global, enabled: false } } });
    expect(changes).toEqual([undefined]);
  }
});

it("resolves the project before listing or changing MCP servers", async () => {
  const config = mcpConfig({ geo: { command: "fixture" } });
  await writeFile(globalMcp(), config);
  app = projectSettings(true);
  expect((await app.request("/api/settings/mcp?projectId=unknown")).status).toBe(404);
  expect((await put("mcp", { projectId: "unknown", name: "geo", enabled: false })).status).toBe(404);
  expect(await readFile(globalMcp(), "utf8")).toBe(config);
});

it("returns 404 for a project-only MCP server when that project is untrusted", async () => {
  const config = mcpConfig({ geo: { command: "fixture" } });
  await writeFile(projectMcp(), config);
  app = projectSettings(false);
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(404);
  expect(await readFile(projectMcp(), "utf8")).toBe(config);
});

it("preserves a BOM while changing only enabled in a project MCP override", async () => {
  const global = mcpConfig({ geo: { command: "fixture" } });
  await writeFile(globalMcp(), global);
  await writeFile(projectMcp(), "\uFEFF" + JSON.stringify({
    autoEnableCodemode: false, mcpServers: { geo: { exposure: "direct" }, other: { command: "fixture" } },
  }));
  app = projectSettings(true);
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(200);
  expect(await readFile(globalMcp(), "utf8")).toBe(global);
  const changed = await readFile(projectMcp(), "utf8");
  expect(changed.charCodeAt(0)).toBe(0xfeff);
  expect(JSON.parse(changed.slice(1))).toEqual({
    autoEnableCodemode: false, mcpServers: { geo: { exposure: "direct", enabled: false }, other: { command: "fixture" } },
  });
});

it.each(["directory", "file"])("rejects a project MCP %s outside the project", async (kind) => {
  const outside = join(agentDir, "outside");
  const target = join(outside, "mcp.json");
  const original = mcpConfig({ geo: { command: "fixture" } });
  await mkdir(outside);
  await writeFile(target, original);
  if (kind === "directory") {
    await rm(join(cwd, ".pi"), { recursive: true });
    await symlink(outside, join(cwd, ".pi"));
  } else {
    await symlink(target, projectMcp());
  }
  app = projectSettings(true);
  expect((await app.request("/api/settings/mcp?projectId=selected")).status).toBe(403);
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(403);
  expect(await readFile(target, "utf8")).toBe(original);
});

it("serializes project MCP changes through in-project aliases to the same file", async () => {
  const nested = join(cwd, "nested");
  const nestedConfig = join(nested, ".pi", "mcp.json");
  const file = join(nested, "shared.json");
  const geo = { command: "fixture-geo" };
  const docs = { command: "fixture-docs" };
  await mkdir(join(nested, ".pi"), { recursive: true });
  await writeFile(file, mcpConfig({ geo, docs }));
  await symlink(file, nestedConfig);
  await symlink(file, projectMcp());
  app = settingsRoutes({
    agentDir, cwd, cliPath,
    resolveProject: async id => ({ rootPath: id === "nested" ? nested : cwd, trusted: true }),
  });

  const responses = await Promise.all([
    put("mcp", { projectId: "selected", name: "geo", enabled: false }),
    put("mcp", { projectId: "nested", name: "docs", enabled: false }),
  ]);
  expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect(await realpath(projectMcp())).toBe(file);
  expect(await realpath(nestedConfig)).toBe(file);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    mcpServers: { geo: { ...geo, enabled: false }, docs: { ...docs, enabled: false } },
  });
});

it("rejects a queued project MCP change after its project loses trust", async () => {
  const global = mcpConfig({ geo: { command: "fixture-global" } });
  await writeFile(globalMcp(), global);
  await writeFile(projectMcp(), mcpConfig({ geo: { command: "fixture-local" } }));
  const held = gate();
  const release = gate();
  const blocker = updateJson(projectMcp(), {}, current => current, {
    async validate() {
      held.open();
      await release.wait;
    },
  });
  await held.wait;

  const resolved = gate();
  let trusted = true;
  app = settingsRoutes({
    agentDir, cwd, cliPath,
    resolveProject: async () => {
      const project = { rootPath: cwd, trusted };
      resolved.open();
      return project;
    },
  });
  const response = put("mcp", { projectId: "selected", name: "geo", enabled: false });
  await resolved.wait;
  trusted = false;
  release.open();
  await blocker;

  expect((await response).status).toBe(409);
  expect(await readFile(globalMcp(), "utf8")).toBe(global);
  expect(JSON.parse(await readFile(projectMcp(), "utf8"))).toEqual({ mcpServers: { geo: { command: "fixture-local" } } });
});

it("rejects a global MCP change if a project override takes effect before replacement", async () => {
  const global = mcpConfig({ geo: { command: "fixture-global" } });
  const local = mcpConfig({ geo: { exposure: "direct" } });
  await writeFile(globalMcp(), global);
  await writeFile(projectMcp(), mcpConfig({}));
  app = settingsRoutes({
    agentDir, cwd, cliPath,
    resolveProject: async () => {
      if ((await readdir(agentDir)).some(file => /^mcp\.json\..+\.tmp$/.test(file))) {
        await writeFile(projectMcp(), local);
      }
      return { rootPath: cwd, trusted: true };
    },
  });

  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(409);
  expect(await readFile(globalMcp(), "utf8")).toBe(global);
  expect(await readFile(projectMcp(), "utf8")).toBe(local);
  expect((await readdir(agentDir)).sort()).toEqual(["mcp.json", "project"]);
});

it("rejects an MCP change if trust changes after the asynchronous project lookup", async () => {
  const local = mcpConfig({ geo: { command: "fixture-local" } });
  await writeFile(projectMcp(), local);
  let trusted = true;
  app = settingsRoutes({
    agentDir, cwd, cliPath,
    resolveProject: async () => {
      const snapshot = { rootPath: cwd, trusted };
      if ((await readdir(join(cwd, ".pi"))).some(file => file.endsWith(".tmp"))) trusted = false;
      return snapshot;
    },
    projectTrusted: () => trusted,
  });

  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false })).status).toBe(409);
  expect(await readFile(projectMcp(), "utf8")).toBe(local);
});

it("lists Pi models without provider credentials and persists only a known global selection", async () => {
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: "http://example.invalid/v1", api: "openai-completions", apiKey: "private-fixture-key",
    headers: { "X-fixture-key": "private-fixture-key" }, models: [{ id: "m1", name: "Fixture" }],
  } } }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
  const response = await app.request("/api/settings/models");
  const list = await response.json() as { models: object[]; defaultModel: unknown };
  expect(response.status).toBe(200);
  expect(list.models).toContainEqual(expect.objectContaining({ provider: "fixture", id: "m1", name: "Fixture" }));
  expect(list.defaultModel).toBeNull();
  expect(JSON.stringify(list)).not.toContain("private-fixture-key");
  expect((await put("models", { provider: "fixture", modelId: "missing" })).status).toBe(400);
  const value = { provider: "fixture", modelId: "m1" };
  expect((await put("models", value)).status).toBe(200);
  const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(settings).toMatchObject({ theme: "dark", defaultProvider: "fixture", defaultModel: "m1" });
  expect(await (await app.request("/api/settings/models")).json()).toMatchObject({ defaultModel: value });
});

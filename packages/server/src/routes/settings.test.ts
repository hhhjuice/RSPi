import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { settingsRoutes } from "./settings.js";

let agentDir: string;
let cwd: string;
let cliPath: string;
let app: ReturnType<typeof settingsRoutes>;
beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "rspi-settings-"));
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

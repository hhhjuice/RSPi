import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { updateJson } from "./json-store.js";
import { resolveDiscoveredCapabilities, saveModelProvider } from "./model-providers.js";
import { settingsRoutes } from "./settings.js";

let agentDir: string, cwd: string, cliPath: string, app: ReturnType<typeof settingsRoutes>;
const globalMcp = () => join(agentDir, "mcp.json"), projectMcp = () => join(cwd, ".pi", "mcp.json");
const mcpCfg = (mcpServers: Record<string, unknown>) => JSON.stringify({ mcpServers });
const gate = () => { let open!: () => void; return { wait: new Promise<void>((r) => { open = r; }), open }; };
const req = (target: ReturnType<typeof settingsRoutes>, route: string, method = "GET", body?: unknown) =>
  target.request("/api/settings/" + route, { method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
const put = (route: string, body: unknown, target = app) => req(target, route, "PUT", body);
const post = (route: string, body: unknown, target = app) => req(target, route, "POST", body);
const projApp = (trusted: boolean, extra?: Partial<Parameters<typeof settingsRoutes>[0]>) => settingsRoutes({
  agentDir, cwd: agentDir, cliPath,
  resolveProject: async (id) => { if (id !== "selected") throw new HTTPException(404, { message: "项目不存在" }); return { rootPath: cwd, trusted }; },
  ...extra,
});

beforeEach(async () => {
  agentDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-settings-")));
  cwd = join(agentDir, "project"); cliPath = join(agentDir, "fixture.mjs");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  app = settingsRoutes({ agentDir, cwd, cliPath });
});
afterEach(() => rm(agentDir, { recursive: true, force: true }));

it("reads/validates permissions and global map settings (with env fallback, BOM, and 409 on legacy/invalid rspi.json)", async () => {
  await writeFile(join(cwd, ".pi", "rspi.json"), JSON.stringify({ permissions: { bashAllowlist: ["local"] } }));
  const rspiPath = join(agentDir, "rspi.json");
  await writeFile(rspiPath, JSON.stringify({ language: "en", permissions: { bashAllowlist: ["global"] } }));
  expect(await (await app.request("/api/settings/permissions")).json()).toEqual({ rules: [], bashAllowlist: ["global"] });
  const rep = { bashAllowlist: ["ls"], rules: [{ tool: "write", action: "ask" }] };
  for (const bad of [{ rules: [] }, { ...rep, extra: true }, { ...rep, uploadConfirmBytes: 0 }]) expect((await put("permissions", bad)).status).toBe(400);
  expect((await put("permissions", rep)).status).toBe(200);
  expect(JSON.parse(await readFile(rspiPath, "utf8"))).toEqual({ language: "en", permissions: rep });

  const prevEnv = process.env.RSPI_TIANDITU_TOKEN; delete process.env.RSPI_TIANDITU_TOKEN;
  const changes: unknown[] = [];
  const nApp = settingsRoutes({ agentDir, cwd, cliPath, notify: (c) => changes.push(c) });
  try {
    expect(await (await nApp.request("/api/settings/map")).json()).toEqual({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "img" });
    process.env.RSPI_TIANDITU_TOKEN = "env-tdt";
    expect(await (await nApp.request("/api/settings/map")).json()).toEqual({ tiandituToken: "env-tdt", tiandituTokenSource: "env", tiandituStyle: "img" });
    await writeFile(rspiPath, JSON.stringify({ language: "zh-CN" }));
    expect(await (await put("map", { tiandituToken: "  my-tdt  ", tiandituStyle: "vec" }, nApp)).json()).toEqual({ tiandituToken: "my-tdt", tiandituTokenSource: "config", tiandituStyle: "vec" });
    expect(await (await put("map", { tiandituStyle: "img" }, nApp)).json()).toEqual({ tiandituToken: "my-tdt", tiandituTokenSource: "config", tiandituStyle: "img" });
    expect(await (await put("map", { tiandituToken: null }, nApp)).json()).toEqual({ tiandituToken: "env-tdt", tiandituTokenSource: "env", tiandituStyle: "img" });
    delete process.env.RSPI_TIANDITU_TOKEN;
    expect(await (await nApp.request("/api/settings/map")).json()).toEqual({ tiandituToken: null, tiandituTokenSource: "none", tiandituStyle: "img" });
    for (const bad of [{}, { extra: true }, { tiandituToken: "has space" }, { tiandituToken: 123 }, { tiandituStyle: "ter" }]) expect((await put("map", bad, nApp)).status).toBe(400);
    expect(changes).toEqual(Array(3).fill({ customType: "rspi-settings", data: { section: "map" } }));

    await writeFile(rspiPath, '\uFEFF{"language":"en","map":{"tiandituToken":"old-key"}}');
    expect(await (await app.request("/api/settings/map")).json()).toEqual({ tiandituToken: "old-key", tiandituTokenSource: "config", tiandituStyle: "img" });
    expect(await (await put("map", { tiandituToken: "new-key", tiandituStyle: "vec" })).json()).toEqual({ tiandituToken: "new-key", tiandituTokenSource: "config", tiandituStyle: "vec" });
    const raw = await readFile(rspiPath, "utf8"); expect(raw.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(raw.slice(1))).toEqual({ language: "en", map: { tiandituToken: "new-key", tiandituStyle: "vec" } });
  } finally { if (prevEnv === undefined) delete process.env.RSPI_TIANDITU_TOKEN; else process.env.RSPI_TIANDITU_TOKEN = prevEnv; }
});

it.each(['{"language":false}', "{", '{"transfer":{"servers":{}}}', '{"permissions":{"rules":[],"bashAllowlist":[],"uploadConfirmBytes":10}}'])(
  "rejects global config saves with 409 when rspi.json is invalid/legacy: %s", async (orig) => {
    const p = join(agentDir, "rspi.json"); await writeFile(p, orig);
    expect((await put("map", { tiandituToken: "k", tiandituStyle: "vec" })).status).toBe(409);
    expect((await put("agent", { memory: { reflectOnSessionEnd: true } })).status).toBe(409);
    if (!orig.includes("uploadConfirmBytes")) expect((await put("permissions", { rules: [], bashAllowlist: ["ls"] })).status).toBe(409);
    expect(await readFile(p, "utf8")).toBe(orig);
  },
);

it("handles MCP listMcp (exit 1 scrubbing, single-flight dedup, shutdown SIGTERM, 502/503) and native Pi trust", async () => {
  const countFile = join(agentDir, "probe-count.txt");
  await writeFile(cliPath, `
    import { appendFileSync } from "node:fs";
    if (process.argv.slice(2).join(" ") !== "mcp list --json" || !process.env.PI_CODING_AGENT_DIR) process.exit(2);
    appendFileSync(${JSON.stringify(countFile)}, "1\\n");
    setTimeout(() => { console.log(JSON.stringify({servers:[{name:"geo",enabled:true,state:"failed",tools:[],authProvider:"sec",error:"sec"}],errors:["sec"]})); process.exitCode = 1; }, 40);
  `);
  const [r1, r2, r3] = await Promise.all([app.request("/api/settings/mcp"), app.request("/api/settings/mcp"), app.request("/api/settings/mcp")]);
  expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
  expect(await r1.json()).toEqual({ servers: [{ name: "geo", enabled: true, state: "failed", tools: [] }], errorCount: 1 });
  expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(1);

  await writeFile(cliPath, `import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => { writeFileSync("stopped","yes"); process.exit(0); }); writeFileSync("started","yes"); setTimeout(() => console.log('{"servers":[],"errors":[]}'), 1800);`);
  const ac = new AbortController(), runApp = settingsRoutes({ agentDir, cliPath, cwd, shutdown: ac.signal });
  const pending = runApp.request("/api/settings/mcp");
  await expect.poll(() => readFile(join(cwd, "started"), "utf8").catch(() => "")).toBe("yes");
  ac.abort(); expect((await pending).status).toBe(503);
  await expect.poll(() => readFile(join(cwd, "stopped"), "utf8").catch(() => "")).toBe("yes");

  const badCli = join(agentDir, "bad.mjs"); await writeFile(badCli, 'console.log("not-json");');
  expect((await settingsRoutes({ agentDir, cwd, cliPath: badCli }).request("/api/settings/mcp")).status).toBe(502);
  expect((await settingsRoutes({ agentDir, cwd, cliPath: badCli, shutdown: AbortSignal.abort() }).request("/api/settings/mcp")).status).toBe(503);

  const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
  await writeFile(cliPath, `import { main } from ${JSON.stringify(pi)}; await main(process.argv.slice(2));`);
  await writeFile(globalMcp(), mcpCfg({ global: { command: "fixture", enabled: false } }));
  await writeFile(projectMcp(), mcpCfg({ local: { command: "fixture", enabled: false } }));
  for (const trusted of [true, false]) {
    if (!trusted) new ProjectTrustStore(agentDir).set(cwd, true);
    const trustBefore = await readFile(join(agentDir, "trust.json"), "utf8").catch(() => null);
    const res = await projApp(trusted).request("/api/settings/mcp?projectId=selected");
    expect(res.status).toBe(200);
    const { servers } = await res.json() as { servers: Array<{ name: string; enabled: boolean }> };
    expect(servers.map((s) => [s.name, s.enabled])).toEqual(trusted ? [["global", false], ["local", false]] : [["global", false]]);
    expect(await readFile(join(agentDir, "trust.json"), "utf8").catch(() => null)).toBe(trustBefore);
  }

  // Single-flight cancellation isolation: cancelling the first caller must not fail concurrent healthy callers,
  // and cancelling all attached callers terminates the shared probe child.
  const isoCli = join(agentDir, "iso-mcp.mjs");
  const isoCount = join(agentDir, "iso-count.txt"), isoStart = join(agentDir, "iso-start.txt"), isoStop = join(agentDir, "iso-stop.txt");
  await writeFile(isoCli, `
    import { appendFileSync, writeFileSync } from "node:fs";
    process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(isoStop)}, "yes"); process.exit(0); });
    appendFileSync(${JSON.stringify(isoCount)}, "1\\n");
    writeFileSync(${JSON.stringify(isoStart)}, "yes");
    setTimeout(() => console.log(JSON.stringify({ servers: [{ name: "geo", enabled: true, state: "connected", tools: ["t1"] }], errors: [] })), 160);
  `);
  const isoApp = settingsRoutes({ agentDir, cliPath: isoCli, cwd });
  const c1 = new AbortController(), c2 = new AbortController();
  const p1 = isoApp.request(new Request("http://localhost/api/settings/mcp", { signal: c1.signal }));
  const p2 = isoApp.request(new Request("http://localhost/api/settings/mcp", { signal: c2.signal }));
  await expect.poll(() => readFile(isoStart, "utf8").catch(() => "")).toBe("yes");
  c1.abort();
  const [res1, res2] = await Promise.all([p1, p2]);
  expect(res1.status).toBe(503);
  expect(res2.status).toBe(200);
  expect(await res2.json()).toEqual({ servers: [{ name: "geo", enabled: true, state: "connected", tools: ["t1"] }], errorCount: 0 });
  expect((await readFile(isoCount, "utf8")).trim().split("\n")).toHaveLength(1);

  await rm(isoStart, { force: true });
  const c3 = new AbortController(), c4 = new AbortController();
  const p3 = isoApp.request(new Request("http://localhost/api/settings/mcp", { signal: c3.signal }));
  const p4 = isoApp.request(new Request("http://localhost/api/settings/mcp", { signal: c4.signal }));
  await expect.poll(() => readFile(isoStart, "utf8").catch(() => "")).toBe("yes");
  c3.abort(); c4.abort();
  expect([(await p3).status, (await p4).status]).toEqual([503, 503]);
  await expect.poll(() => readFile(isoStop, "utf8").catch(() => "")).toBe("yes");
});

it.each([
  { trusted: true, local: { command: "p" }, target: "project" },
  { trusted: true, local: { exposure: "direct" }, target: "project" },
  { trusted: true, local: null, target: "global" },
  { trusted: false, local: { command: "p" }, target: "global" },
])("toggles effective $target MCP definition with trust=$trusted", async ({ trusted, local, target }) => {
  const g = { command: "g", env: { TEST: "ex" } }, origG = mcpCfg({ geo: g }), origP = mcpCfg(local ? { geo: local } : {});
  await writeFile(globalMcp(), origG); await writeFile(projectMcp(), origP);
  const changes: Array<string | undefined> = [];
  const pApp = settingsRoutes({ agentDir, cwd, cliPath, resolveProject: async () => ({ rootPath: cwd, trusted }), notify: (_c, pid) => changes.push(pid) });
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, pApp)).status).toBe(200);
  if (target === "project") {
    expect(await readFile(globalMcp(), "utf8")).toBe(origG);
    expect(JSON.parse(await readFile(projectMcp(), "utf8"))).toEqual({ mcpServers: { geo: { ...local, enabled: false } } });
    expect(changes).toEqual(["selected"]);
  } else {
    expect(await readFile(projectMcp(), "utf8")).toBe(origP);
    expect(JSON.parse(await readFile(globalMcp(), "utf8"))).toEqual({ mcpServers: { geo: { ...g, enabled: false } } });
    expect(changes).toEqual([undefined]);
  }
});

it("enforces MCP toggle/BOM/symlink/alias-lock/TOCTOU/CRUD/namespace-clash/extension guards", async () => {
  await writeFile(globalMcp(), JSON.stringify({ autoEnableCodemode: false, mcpServers: { geo: { command: "test", env: { TEST: "sec" } } } }));
  expect((await put("mcp", { name: "geo", enabled: false, command: "x" })).status).toBe(400);
  expect((await put("mcp", { name: "missing", enabled: false })).status).toBe(404);
  expect((await put("mcp", { name: "toString", enabled: false })).status).toBe(404);
  expect(await (await put("mcp", { name: "geo", enabled: false })).json()).toEqual({ name: "geo", enabled: false });
  expect(JSON.parse(await readFile(globalMcp(), "utf8")).mcpServers.geo).toMatchObject({ command: "test", enabled: false });

  // Unknown project 404, untrusted project-only 404, BOM preservation
  expect((await projApp(true).request("/api/settings/mcp?projectId=unknown")).status).toBe(404);
  expect((await put("mcp", { projectId: "unknown", name: "geo", enabled: false }, projApp(true))).status).toBe(404);
  await writeFile(projectMcp(), mcpCfg({ onlyLocal: { command: "f" } }));
  expect((await put("mcp", { projectId: "selected", name: "onlyLocal", enabled: false }, projApp(false))).status).toBe(404);
  await writeFile(projectMcp(), "\uFEFF" + JSON.stringify({ autoEnableCodemode: false, mcpServers: { geo: { exposure: "direct" }, other: { command: "f" } } }));
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, projApp(true))).status).toBe(200);
  const bomTxt = await readFile(projectMcp(), "utf8"); expect(bomTxt.charCodeAt(0)).toBe(0xfeff);
  expect(JSON.parse(bomTxt.slice(1)).mcpServers.geo).toEqual({ exposure: "direct", enabled: false });

  // CRUD across global & project, secret preservation, namespace clash, untrusted isolation
  const tApp = projApp(true);
  expect((await post("mcp/servers", { name: "ers", scope: "global", transport: "http", url: "http://127.0.0.1:65530/mcp", headers: { Authorization: "Bearer sec-ers" }, exposure: "deferred", timeout: 300 }, tApp)).status).toBe(201);
  expect((await post("mcp/servers", { name: "local-fs", scope: "project", projectId: "selected", transport: "stdio", command: "npx", args: ["-y", "demo"], env: { API_TOKEN: "sec-env", DROP: "x" } }, tApp)).status).toBe(201);
  const cfg = await (await tApp.request("/api/settings/mcp/config?projectId=selected")).json() as { canWriteProject: boolean; servers: Array<Record<string, unknown>> };
  expect(cfg.canWriteProject).toBe(true); expect(JSON.stringify(cfg)).not.toContain("sec-ers"); expect(JSON.stringify(cfg)).not.toContain("sec-env");
  expect(cfg.servers).toContainEqual(expect.objectContaining({ name: "ers", scope: "global", headerKeys: ["Authorization"] }));
  expect(cfg.servers).toContainEqual(expect.objectContaining({ name: "local-fs", scope: "project", envKeys: ["API_TOKEN", "DROP"] }));
  expect((await put("mcp/servers/ers", { projectId: "selected", transport: "http", url: "http://127.0.0.1:65531/mcp", headers: { Authorization: "" }, timeout: 120 }, tApp)).status).toBe(200);
  expect(JSON.parse(await readFile(globalMcp(), "utf8")).mcpServers.ers.headers).toEqual({ Authorization: "Bearer sec-ers" });
  expect((await put("mcp/servers/local-fs", { projectId: "selected", transport: "stdio", command: "node", args: ["a.js"], env: { API_TOKEN: "", DROP: null } }, tApp)).status).toBe(200);
  expect(JSON.parse((await readFile(projectMcp(), "utf8")).replace(/^\uFEFF/, "")).mcpServers["local-fs"].env).toEqual({ API_TOKEN: "sec-env" });
  expect((await post("mcp/servers", { name: "my-srv", scope: "global", transport: "http", url: "http://127.0.0.1:65520/mcp" }, tApp)).status).toBe(201);
  expect((await post("mcp/servers", { name: "my_srv", scope: "global", transport: "http", url: "http://127.0.0.1:65521/mcp" }, tApp)).status).toBe(409);
  expect((await tApp.request("/api/settings/mcp/servers/local-fs?projectId=selected", { method: "DELETE" })).status).toBe(204);
  const uApp = projApp(false);
  expect((await post("mcp/servers", { name: "blk", scope: "project", projectId: "selected", transport: "http", url: "http://127.0.0.1:9000/mcp" }, uApp)).status).toBe(403);
  expect((await put("mcp/servers/local-fs", { projectId: "selected", transport: "stdio", command: "node" }, uApp)).status).toBe(404);

  // In-project alias serialization
  const nested = join(cwd, "nested"), shared = join(nested, "shared.json");
  await mkdir(join(nested, ".pi"), { recursive: true }); await writeFile(shared, mcpCfg({ a: { command: "fa" }, b: { command: "fb" } }));
  await rm(projectMcp(), { force: true }); await symlink(shared, projectMcp()); await symlink(shared, join(nested, ".pi", "mcp.json"));
  const aliasApp = settingsRoutes({ agentDir, cwd, cliPath, resolveProject: async (id) => ({ rootPath: id === "nested" ? nested : cwd, trusted: true }) });
  const [ar1, ar2] = await Promise.all([put("mcp", { projectId: "selected", name: "a", enabled: false }, aliasApp), put("mcp", { projectId: "nested", name: "b", enabled: false }, aliasApp)]);
  expect([ar1.status, ar2.status]).toEqual([200, 200]);
  expect(JSON.parse(await readFile(shared, "utf8"))).toEqual({ mcpServers: { a: { command: "fa", enabled: false }, b: { command: "fb", enabled: false } } });

  // TOCTOU: queued write loses trust -> 409; override appears mid-write -> 409; trust revoked after lookup -> 409
  await rm(projectMcp()); await writeFile(globalMcp(), mcpCfg({ geo: { command: "fg" } })); await writeFile(projectMcp(), mcpCfg({ geo: { command: "fl" } }));
  const held = gate(), rel = gate(), resG = gate(); let trustFlag = true;
  const blocker = updateJson(projectMcp(), {}, (c) => c, { async validate() { held.open(); await rel.wait; } });
  await held.wait;
  const raceApp = settingsRoutes({ agentDir, cwd, cliPath, resolveProject: async () => { const p = { rootPath: cwd, trusted: trustFlag }; resG.open(); return p; } });
  const queued = put("mcp", { projectId: "selected", name: "geo", enabled: false }, raceApp);
  await resG.wait; trustFlag = false; rel.open(); await blocker;
  expect((await queued).status).toBe(409);

  await writeFile(projectMcp(), mcpCfg({}));
  const ovApp = settingsRoutes({ agentDir, cwd, cliPath, resolveProject: async () => { if ((await readdir(agentDir)).some((f) => /^mcp\.json\..+\.tmp$/.test(f))) await writeFile(projectMcp(), mcpCfg({ geo: { exposure: "direct" } })); return { rootPath: cwd, trusted: true }; } });
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, ovApp)).status).toBe(409);

  let liveTrust = true;
  const postTrustApp = settingsRoutes({ agentDir, cwd, cliPath, resolveProject: async () => { const s = { rootPath: cwd, trusted: liveTrust }; if ((await readdir(join(cwd, ".pi"))).some((f) => f.endsWith(".tmp"))) liveTrust = false; return s; }, projectTrusted: () => liveTrust });
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, postTrustApp)).status).toBe(409);

  // External symlink escape (file & dir) -> 403
  const outside = join(agentDir, "outside"); await mkdir(outside); await writeFile(join(outside, "mcp.json"), mcpCfg({ geo: { command: "f" } }));
  await rm(projectMcp(), { force: true }); await symlink(join(outside, "mcp.json"), projectMcp());
  expect((await projApp(true).request("/api/settings/mcp?projectId=selected")).status).toBe(403);
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, projApp(true))).status).toBe(403);
  await rm(join(cwd, ".pi"), { recursive: true }); await symlink(outside, join(cwd, ".pi"));
  expect((await put("mcp", { projectId: "selected", name: "geo", enabled: false }, projApp(true))).status).toBe(403);
  await rm(join(cwd, ".pi"), { force: true }); await mkdir(join(cwd, ".pi"), { recursive: true });

  // Extension scope MCP rejects PUT/DELETE with 400
  try {
    vi.resetModules();
    vi.doMock("./pi-mcp.js", async () => ({
      ...(await vi.importActual<typeof import("./pi-mcp.js")>("./pi-mcp.js")),
      loadMcpConfig: vi.fn(async () => ({ servers: [{ name: "ext-srv", scope: "extension" as const, source: globalMcp(), enabled: true, config: { url: "http://127.0.0.1:65530/mcp" } }], errors: [] })),
    }));
    const { settingsRoutes: mocked } = await import("./settings.js");
    const mApp = mocked({ agentDir, cwd: agentDir, cliPath, resolveProject: async () => ({ rootPath: cwd, trusted: true }) });
    expect((await put("mcp/servers/ext-srv", { projectId: "selected", transport: "http", url: "http://127.0.0.1:65531/mcp" }, mApp)).status).toBe(400);
    expect((await mApp.request("/api/settings/mcp/servers/ext-srv?projectId=selected", { method: "DELETE" })).status).toBe(400);
  } finally { vi.doUnmock("./pi-mcp.js"); vi.resetModules(); }
});

it("manages model providers, preset read-only catalog rules, rollback, discovery capabilities, and cross-module lock safety", async () => {
  const changed: string[] = [];
  const fakeFetch = async (input: string | URL | Request) => {
    expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
    return new Response(JSON.stringify({ data: [{ id: "qwen3-vl-32b", max_model_len: 65536 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  app = settingsRoutes({ agentDir, cwd, cliPath, onConfigChanged: (s) => changed.push(s), fetchImpl: fakeFetch as typeof fetch });

  const empty = await (await app.request("/api/settings/models")).json() as { models: unknown[]; providers: unknown[]; presets: Array<{ id: string }> };
  expect(empty.models).toEqual([]); expect(empty.presets.some((p) => p.id === "openai")).toBe(true);
  expect(await (await post("models/providers/discover", { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions" })).json()).toEqual({ models: [{ id: "qwen3-vl-32b", reasoning: true, input: ["text", "image"], contextWindow: 65536 }] });
  expect((await post("models/providers/discover", { baseUrl: "file:///etc/passwd" })).status).toBe(400);

  // Custom provider + secret scrubbing + edit preserving empty secrets + default selection + delete reconciliation
  const c1 = await post("models/providers", { id: "local-vllm", name: "本地 vLLM", api: "openai-completions", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "sec-tok-123", headers: { "X-Custom": "sec-hdr" }, models: [{ id: "qwen3-32b", name: "Qwen3 32B", reasoning: true, input: ["text", "image"] }] });
  expect(c1.status).toBe(201); const b1 = await c1.json() as { models: Array<{ provider: string; id: string }>; providers: Array<{ id: string }> };
  expect(JSON.stringify(b1)).not.toContain("sec-tok-123"); expect(JSON.stringify(b1)).not.toContain("sec-hdr");
  expect((await put("models", { provider: "local-vllm", modelId: "missing" })).status).toBe(400);
  expect((await put("models", { provider: "local-vllm", modelId: "qwen3-32b", thinkingLevel: "high" })).status).toBe(200);
  expect(await (await app.request("/api/settings/models")).json()).toMatchObject({ defaultModel: { provider: "local-vllm", modelId: "qwen3-32b" }, defaultThinkingLevel: "high" });
  expect((await put("models/providers/local-vllm", { name: "更新", headers: { "X-Custom": "" }, models: [{ id: "qwen3-32b", reasoning: true }] })).status).toBe(200);
  expect(JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")).providers["local-vllm"]).toMatchObject({ apiKey: "sec-tok-123", headers: { "X-Custom": "sec-hdr" } });

  // Concurrent cross-module settings.json writes (models + skills) & concurrent provider creates must not lose updates
  await mkdir(join(agentDir, "skills", "s-lock"), { recursive: true });
  await writeFile(join(agentDir, "skills", "s-lock", "SKILL.md"), "---\nname: s-lock\ndescription: lock\n---\nbody\n");
  const skillId = ((await (await app.request("/api/settings/skills")).json()) as { skills: Array<{ id: string; name: string }> }).skills.find((s) => s.name === "s-lock")!.id;
  const [mLock, sLock, pA, pB] = await Promise.all([
    put("models", { provider: "local-vllm", modelId: "qwen3-32b", thinkingLevel: "low" }),
    put(`skills/${skillId}/enabled`, { enabled: false }),
    post("models/providers", { id: "peer-a", baseUrl: "http://127.0.0.1:8001/v1", models: [{ id: "ma" }] }),
    post("models/providers", { id: "peer-b", baseUrl: "http://127.0.0.1:8002/v1", models: [{ id: "mb" }] }),
  ]);
  expect([mLock.status, sLock.status, pA.status, pB.status]).toEqual([200, 200, 201, 201]);
  const mergedSettings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(mergedSettings).toMatchObject({ defaultThinkingLevel: "low" });
  expect(mergedSettings.skills?.length).toBeGreaterThan(0);
  expect(Object.keys(JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")).providers)).toEqual(expect.arrayContaining(["local-vllm", "peer-a", "peer-b"]));
  await app.request("/api/settings/models/providers/peer-a", { method: "DELETE" });
  await app.request("/api/settings/models/providers/peer-b", { method: "DELETE" });

  // Preset read-only catalog rules, legacy overlay cleanup & Pi runtime validation, default reconcile
  const modelsPath = join(agentDir, "models.json"), authPath = join(agentDir, "auth.json");
  expect((await post("models/providers", { id: "deepseek", apiKey: "sk-ds-1", models: [{ id: "deepseek-flash", reasoning: false }] })).status).toBe(400);
  expect((await post("models/providers", { id: "deepseek", apiKey: "sk-ds-1", models: [{ id: "deepseek-v5-preview", reasoning: true, input: ["text", "image"] }] })).status).toBe(201);
  const afterDel = await (await app.request("/api/settings/models/providers/local-vllm", { method: "DELETE" })).json() as { models: Array<{ provider: string }>; defaultModel: { provider: string } | null };
  expect(afterDel.defaultModel?.provider).toBe("deepseek"); expect(changed.filter((s) => s === "models").length).toBeGreaterThanOrEqual(4);
  expect((await put("models/providers/deepseek", { apiKey: "sk-ds-bad", models: [{ id: "deepseek-v4-pro", reasoning: false }] })).status).toBe(400);
  expect(JSON.parse(await readFile(authPath, "utf8")).deepseek.key).toBe("sk-ds-1");

  await writeFile(modelsPath, JSON.stringify({ providers: { deepseek: { baseUrl: "https://proxy.example/v1", models: [{ id: "deepseek-flash", reasoning: false }, { id: "deepseek-extra-1", reasoning: true, input: ["text"] }] } } }));
  const before = await (await app.request("/api/settings/models")).json() as { providers: Array<{ id: string; customModels: Array<{ id: string }> }> };
  expect(before.providers.find((p) => p.id === "deepseek")?.customModels.map((m) => m.id)).toEqual(["deepseek-extra-1"]);
  expect((await put("models/providers/deepseek", { baseUrl: "https://proxy2.example/v1" })).status).toBe(200);
  expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.deepseek).toEqual({ baseUrl: "https://proxy2.example/v1", models: [{ id: "deepseek-extra-1", reasoning: true, input: ["text"] }] });

  await writeFile(modelsPath, JSON.stringify({ providers: { deepseek: { api: "openai-completions", models: [{ id: "deepseek-flash", reasoning: false }] } } }));
  expect((await put("models/providers/deepseek", { apiKey: "sk-ds-2" })).status).toBe(200);
  expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.deepseek).toBeUndefined();
  const rt = await ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
  expect(rt.getError()).toBeUndefined(); expect(rt.getModels("deepseek").length).toBeGreaterThan(0);

  // Invalid override & corrupt-file rollback preserve existing credentials
  for (const bad of [{ baseUrl: "file:///tmp/x" }, { api: "unsupported" }]) expect((await put("models/providers/deepseek", { ...bad, apiKey: "new" })).status).toBe(400);
  expect(JSON.parse(await readFile(authPath, "utf8")).deepseek.key).toBe("sk-ds-2");
  await writeFile(modelsPath, "{");
  await expect(saveModelProvider(agentDir, cwd, "update", "deepseek", { baseUrl: "https://e.invalid/v1", apiKey: "new" })).rejects.toThrow(SyntaxError);
  expect(JSON.parse(await readFile(authPath, "utf8")).deepseek.key).toBe("sk-ds-2");
  const origM = { providers: { deepseek: { apiKey: "orig-key" } } };
  await writeFile(modelsPath, JSON.stringify(origM)); await writeFile(authPath, "{");
  await expect(saveModelProvider(agentDir, cwd, "update", "deepseek", { baseUrl: "https://e.invalid/v1", apiKey: "new" })).rejects.toThrow(SyntaxError);
  expect(JSON.parse(await readFile(modelsPath, "utf8"))).toEqual(origM);

  // deleteModelProvider tolerates non-object settings.json (e.g. null)
  await writeFile(authPath, "{}");
  await writeFile(join(agentDir, "settings.json"), "null");
  expect((await app.request("/api/settings/models/providers/deepseek", { method: "DELETE" })).status).toBe(200);
});

it("resolves discovered model capabilities (OpenRouter, Pi catalog, models-store.json, heuristics) and excludes builtin IDs", async () => {
  await writeFile(join(agentDir, "models-store.json"), JSON.stringify({
    openai: { checkedAt: Date.now(), models: [{ id: "cached-store-model", reasoning: true, input: ["text", "image"] }, { id: "cached-image-gen", type: "image", reasoning: false, input: ["text"] }] },
    stale: { checkedAt: Date.now() - 86_400_000, models: [{ id: "deepseek-flash", reasoning: false }, { id: "gpt-4.1", reasoning: true, input: ["text"] }, { id: "cached-partial", reasoning: true }, { id: "cached-partial", input: ["text", "image"] }] },
  }));
  const mockDisc = (data: unknown[]) => settingsRoutes({ agentDir, cwd, cliPath, fetchImpl: (async () => new Response(JSON.stringify({ data }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch });
  const r1 = await post("models/providers/discover", { providerId: "deepseek", baseUrl: "https://api.deepseek.com/v1", api: "openai-completions" }, mockDisc([{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }, { id: "deepseek-v5-preview" }]));
  expect(await r1.json()).toEqual({ models: [{ id: "deepseek-v5-preview", reasoning: false, input: ["text"] }] });

  const dApp = mockDisc([
    { id: "openrouter-ov", architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["temperature", "reasoning"] },
    { id: "openai/gpt-4.1", architecture: { input_modalities: ["text"] }, supported_parameters: ["temperature"] },
    { id: "deepseek-v4-pro", architecture: { input_modalities: ["text", "image"] } },
    { id: "my-proxy/deepseek-flash", supports_vision: false, thinking: false },
    { id: "proxy/gpt-4.1", capabilities: { reasoning: true } },
    { id: "proxy/cached-store-model" }, { id: "cached-partial" },
    { id: "unknown-plain-7b", supports_vision: true }, { id: "unknown-qwen3-vl-8b" },
    { id: "", name: " models/gemini-2.5-pro ", display_name: "", displayName: "Gemini 2.5 Pro" },
    "  models/gemini-2.5-flash  ", { id: "   ", name: "   " },
  ]);
  const res = await (await post("models/providers/discover", { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions" }, dApp)).json() as { models: Array<{ id: string; name?: string; reasoning?: boolean; input?: string[] }> };
  const byId = new Map(res.models.map((m) => [m.id, m]));
  expect(byId.get("openrouter-ov")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("openai/gpt-4.1")).toMatchObject({ reasoning: false, input: ["text"] });
  expect(byId.get("deepseek-v4-pro")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("my-proxy/deepseek-flash")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("proxy/gpt-4.1")).toMatchObject({ reasoning: false, input: ["text", "image"] });
  expect(byId.get("proxy/cached-store-model")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("cached-partial")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("unknown-plain-7b")).toMatchObject({ reasoning: false, input: ["text"] });
  expect(byId.get("unknown-qwen3-vl-8b")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("gemini-2.5-pro")).toMatchObject({ name: "Gemini 2.5 Pro", reasoning: true, input: ["text", "image"] });
  expect(byId.get("gemini-2.5-flash")).toMatchObject({ reasoning: true, input: ["text", "image"] });

  await writeFile(join(agentDir, "models-store.json"), "{corrupt");
  expect((await post("models/providers/discover", { baseUrl: "https://openrouter.ai/api/v1" }, dApp)).status).toBe(200);

  const cat = { exact: new Map([["cat-vr", { reasoning: true, input: ["text" as const, "image" as const] }]]), bare: new Map([["cat-vr", { reasoning: true, input: ["text" as const, "image" as const] }]]) };
  expect(resolveDiscoveredCapabilities({ supports_vision: true }, "plain", { exact: new Map(), bare: new Map() })).toEqual({ reasoning: false, input: ["text"] });
  expect(resolveDiscoveredCapabilities({ architecture: { input_modalities: [] }, supported_parameters: [] }, "cat-vr", cat)).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(resolveDiscoveredCapabilities({ architecture: { input_modalities: [null, 123, " "] }, supported_parameters: [null, ""] }, "cat-vr", cat)).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(resolveDiscoveredCapabilities({ architecture: { input_modalities: [" TEXT ", "IMAGE"] }, supported_parameters: [" Reasoning "] }, "plain", { exact: new Map(), bare: new Map() })).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(resolveDiscoveredCapabilities({ architecture: { input_modalities: ["TEXT"] }, supported_parameters: ["TEMPERATURE"] }, "cat-vr", cat)).toEqual({ reasoning: false, input: ["text"] });
});

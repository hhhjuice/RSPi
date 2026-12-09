import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRuntime, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { updateJson } from "./json-store.js";
import { resolveDiscoveredCapabilities, saveModelProvider } from "./model-providers.js";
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
  expect(effective).toEqual({ rules: [], bashAllowlist: ["global"] });
  const replacement = { bashAllowlist: ["ls"], rules: [{ tool: "write", action: "ask" }] };
  expect((await put("permissions", { rules: [] })).status).toBe(400);
  expect((await put("permissions", { ...replacement, extra: true })).status).toBe(400);
  expect((await put("permissions", { ...replacement, uploadConfirmBytes: 0 })).status).toBe(400);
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

it("manages model providers (preset and custom), filters models strictly to added providers, discovers models and reconciles default on delete", async () => {
  const changed: string[] = [];
  const fakeFetch = async (input: string | URL | Request) => {
    expect(String(input)).toBe("http://127.0.0.1:8000/v1/models");
    return new Response(JSON.stringify({ data: [{ id: "qwen3-vl-32b", max_model_len: 65536 }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  app = settingsRoutes({
    agentDir,
    cwd,
    cliPath,
    onConfigChanged: (section) => changed.push(section),
    fetchImpl: fakeFetch as typeof fetch,
  });

  // 初始未添加任何提供商时，不应返回未配置的内置模型
  const empty = await (await app.request("/api/settings/models")).json() as {
    models: unknown[];
    providers: unknown[];
    presets: Array<{ id: string }>;
  };
  expect(empty.models).toEqual([]);
  expect(empty.providers).toEqual([]);
  expect(empty.presets.some((p) => p.id === "openai")).toBe(true);

  // 远端自动探测模型列表
  const discovered = await app.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions" }),
  });
  expect(discovered.status).toBe(200);
  expect(await discovered.json()).toEqual({
    models: [{ id: "qwen3-vl-32b", reasoning: true, input: ["text", "image"], contextWindow: 65536 }],
  });

  // 拒绝非 http(s) 协议的探测地址
  const badDiscover = await app.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseUrl: "file:///etc/passwd" }),
  });
  expect(badDiscover.status).toBe(400);

  // 添加自定义提供商
  const createdCustom = await app.request("/api/settings/models/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "local-vllm",
      name: "本地 vLLM",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "super-secret-token-123",
      headers: { "X-Custom": "secret-header-val" },
      models: [{ id: "qwen3-32b", name: "Qwen3 32B", reasoning: true, input: ["text", "image"] }],
    }),
  });
  expect(createdCustom.status).toBe(201);
  const customBody = await createdCustom.json() as {
    models: Array<{ provider: string; id: string }>;
    providers: Array<{ id: string; hasApiKey: boolean; headerKeys: string[] }>;
  };
  expect(customBody.models).toEqual([
    expect.objectContaining({ provider: "local-vllm", id: "qwen3-32b", reasoning: true }),
  ]);
  expect(customBody.providers[0]).toMatchObject({ id: "local-vllm", hasApiKey: true, headerKeys: ["X-Custom"] });
  expect(JSON.stringify(customBody)).not.toContain("super-secret-token-123");
  expect(JSON.stringify(customBody)).not.toContain("secret-header-val");

  // 设为默认模型与思考强度
  expect((await put("models", { provider: "local-vllm", modelId: "qwen3-32b", thinkingLevel: "high" })).status).toBe(200);
  const afterDefault = await (await app.request("/api/settings/models")).json() as {
    defaultModel: { provider: string; modelId: string };
    defaultThinkingLevel: string;
  };
  expect(afterDefault.defaultModel).toEqual({ provider: "local-vllm", modelId: "qwen3-32b" });
  expect(afterDefault.defaultThinkingLevel).toBe("high");

  // 编辑时留空密钥与请求头值应保留原值
  const edited = await app.request("/api/settings/models/providers/local-vllm", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "本地 vLLM 更新",
      headers: { "X-Custom": "" },
      models: [{ id: "qwen3-32b", name: "Qwen3 32B", reasoning: true }],
    }),
  });
  expect(edited.status).toBe(200);
  const savedModelsJson = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8"));
  expect(savedModelsJson.providers["local-vllm"].apiKey).toBe("super-secret-token-123");
  expect(savedModelsJson.providers["local-vllm"].headers).toEqual({ "X-Custom": "secret-header-val" });

  // 添加预设厂商并写入 auth.json
  const createdPreset = await app.request("/api/settings/models/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "deepseek", apiKey: "sk-deepseek-secret-999" }),
  });
  expect(createdPreset.status).toBe(201);
  const withPreset = await createdPreset.json() as {
    models: Array<{ provider: string }>;
    providers: Array<{ id: string }>;
  };
  expect(new Set(withPreset.models.map((m) => m.provider))).toEqual(new Set(["local-vllm", "deepseek"]));
  expect(JSON.stringify(withPreset)).not.toContain("sk-deepseek-secret-999");

  // 删除 local-vllm 后默认模型应自动迁移到剩余提供商并清理 local-vllm
  const deleted = await app.request("/api/settings/models/providers/local-vllm", { method: "DELETE" });
  expect(deleted.status).toBe(200);
  const afterDelete = await deleted.json() as {
    models: Array<{ provider: string }>;
    defaultModel: { provider: string; modelId: string } | null;
  };
  expect(afterDelete.models.every((m) => m.provider === "deepseek")).toBe(true);
  expect(afterDelete.defaultModel?.provider).toBe("deepseek");
  expect(changed.filter((s) => s === "models").length).toBeGreaterThanOrEqual(4);
});

it("rejects builtin same-ID model overrides, cleans legacy overrides while keeping extra models, and excludes catalog models on discovery", async () => {
  const modelsPath = join(agentDir, "models.json");
  const authPath = join(agentDir, "auth.json");

  // 1. 创建预设厂商时传入目录同 ID 模型 -> 400 且不写入凭据
  const badCreate = await app.request("/api/settings/models/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "deepseek",
      apiKey: "sk-deepseek-1",
      models: [{ id: "deepseek-flash", reasoning: false, input: ["text"] }],
    }),
  });
  expect(badCreate.status).toBe(400);
  expect(await badCreate.text()).toContain("该模型的能力由提供商自动提供，无需手动配置");
  expect(JSON.parse(await readFile(authPath, "utf8"))).toEqual({});
  await expect(readFile(modelsPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  // 2. 创建预设厂商并附加目录外模型 -> 201
  const createdWithExtra = await app.request("/api/settings/models/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: "deepseek",
      apiKey: "sk-deepseek-1",
      models: [{ id: "deepseek-v5-preview", reasoning: true, input: ["text", "image"] }],
    }),
  });
  expect(createdWithExtra.status).toBe(201);
  expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.deepseek.models).toEqual([
    { id: "deepseek-v5-preview", reasoning: true, input: ["text", "image"] },
  ]);

  // 3. 编辑预设厂商时传入目录同 ID 模型 -> 400 且保留原凭据与配置
  const badUpdate = await put("models/providers/deepseek", {
    apiKey: "sk-deepseek-replaced",
    models: [{ id: "deepseek-v4-pro", reasoning: false }],
  });
  expect(badUpdate.status).toBe(400);
  expect(await badUpdate.text()).toContain("该模型的能力由提供商自动提供，无需手动配置");
  expect(JSON.parse(await readFile(authPath, "utf8")).deepseek.key).toBe("sk-deepseek-1");

  // 4. 历史 models.json 中含同 ID 覆盖与目录外附加模型：读取时不暴露同 ID 覆盖，保存时清理同 ID 覆盖并保留附加模型
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        deepseek: {
          baseUrl: "https://proxy.example/v1",
          models: [
            { id: "deepseek-flash", reasoning: false, input: ["text"] },
            { id: "deepseek-extra-1", reasoning: true, input: ["text"] },
          ],
        },
      },
    }),
  );
  const beforeSave = await (await app.request("/api/settings/models")).json() as {
    providers: Array<{ id: string; customModels: Array<{ id: string }> }>;
  };
  expect(beforeSave.providers.find((p) => p.id === "deepseek")?.customModels.map((m) => m.id)).toEqual([
    "deepseek-extra-1",
  ]);

  const savedKeepingExtra = await put("models/providers/deepseek", {
    baseUrl: "https://proxy2.example/v1",
  });
  expect(savedKeepingExtra.status).toBe(200);
  expect(JSON.parse(await readFile(modelsPath, "utf8")).providers.deepseek).toEqual({
    baseUrl: "https://proxy2.example/v1",
    models: [{ id: "deepseek-extra-1", reasoning: true, input: ["text"] }],
  });

  // 5. 历史 models.json 仅含同 ID 覆盖项时，保存后删除 models 键
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        deepseek: {
          baseUrl: "https://proxy2.example/v1",
          models: [{ id: "deepseek-flash", reasoning: false }],
        },
      },
    }),
  );
  const savedCleanOverlay = await put("models/providers/deepseek", {
    baseUrl: "https://proxy3.example/v1",
  });
  expect(savedCleanOverlay.status).toBe(200);
  const cleanedOverlay = JSON.parse(await readFile(modelsPath, "utf8")).providers.deepseek;
  expect(cleanedOverlay).toEqual({ baseUrl: "https://proxy3.example/v1" });
  expect("models" in cleanedOverlay).toBe(false);

  // 5b. 历史 models.json 仅含 { api, models: [<catalogId>] } 时，保存后整条 overlay 清除且 Pi 运行时零错误
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        deepseek: {
          api: "openai-completions",
          models: [{ id: "deepseek-flash", reasoning: false }],
        },
      },
    }),
  );
  const savedDropInvalidOverlay = await put("models/providers/deepseek", {
    apiKey: "sk-deepseek-2",
  });
  expect(savedDropInvalidOverlay.status).toBe(200);
  const afterDropModelsJson = JSON.parse(await readFile(modelsPath, "utf8"));
  expect(afterDropModelsJson.providers.deepseek).toBeUndefined();
  const runtimeAfterDrop = await ModelRuntime.create({
    authPath,
    modelsPath,
    allowModelNetwork: false,
  });
  expect(runtimeAfterDrop.getError()).toBeUndefined();
  expect(runtimeAfterDrop.getModels("deepseek").length).toBeGreaterThan(0);

  // 6. 预设厂商发现模型时排除其目录已收录 ID，仅返回可附加的新模型
  const discoverApp = settingsRoutes({
    agentDir,
    cwd,
    cliPath,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "deepseek-flash" },
            { id: "deepseek-v4-pro" },
            { id: "deepseek-v5-preview" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });
  const builtinDiscovered = await discoverApp.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      providerId: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      api: "openai-completions",
    }),
  });
  expect(builtinDiscovered.status).toBe(200);
  expect(await builtinDiscovered.json()).toEqual({
    models: [{ id: "deepseek-v5-preview", reasoning: false, input: ["text"] }],
  });
});

it("resolves discovered model capabilities via OpenRouter fields, Pi catalog (including models-store.json), and heuristic fallback", async () => {
  await writeFile(
    join(agentDir, "models-store.json"),
    JSON.stringify({
      openai: {
        checkedAt: Date.now(),
        models: [
          {
            id: "cached-store-model",
            provider: "openai",
            reasoning: true,
            input: ["text", "image"],
          },
          {
            id: "cached-image-gen",
            type: "image",
            provider: "openai",
            reasoning: false,
            input: ["text"],
          },
        ],
      },
    }),
  );

  const discoverApp = settingsRoutes({
    agentDir,
    cwd,
    cliPath,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [
            // 1. OpenRouter 原生字段优先（覆盖名称猜测和目录）
            {
              id: "openrouter-override",
              architecture: { input_modalities: ["text", "image"] },
              supported_parameters: ["temperature", "reasoning"],
            },
            {
              id: "openai/gpt-4.1",
              architecture: { input_modalities: ["text"] },
              supported_parameters: ["temperature"],
            },
            // 1b. 仅部分 OpenRouter 原生字段：vision 由原生字段判定，reasoning 回退 Pi 目录
            {
              id: "deepseek-v4-pro",
              architecture: { input_modalities: ["text", "image"] },
            },
            // 2. 去除 vendor/ 前缀匹配 Pi 内置目录（忽略未核实的第三方能力字段）
            {
              id: "my-proxy/deepseek-flash",
              supports_vision: false,
              thinking: false,
            },
            {
              id: "custom-vendor/gpt-4.1",
              capabilities: { reasoning: true },
            },
            // 2b. 命中 Pi 本地缓存的 models-store.json
            { id: "proxy/cached-store-model" },
            // 3. 未知模型回退 guessModelCapabilities（且忽略未核实厂商字段）
            { id: "unknown-plain-7b", supports_vision: true, supports_reasoning: true },
            { id: "unknown-qwen3-vl-8b" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });

  const res = await discoverApp.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://openrouter.ai/api/v1",
      api: "openai-completions",
    }),
  });
  expect(res.status).toBe(200);
  const payload = await res.json() as { models: Array<{ id: string; reasoning?: boolean; input?: string[] }> };
  const byId = new Map(payload.models.map((m) => [m.id, m]));

  expect(byId.get("openrouter-override")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("openai/gpt-4.1")).toMatchObject({ reasoning: false, input: ["text"] });
  expect(byId.get("deepseek-v4-pro")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("my-proxy/deepseek-flash")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("custom-vendor/gpt-4.1")).toMatchObject({ reasoning: false, input: ["text", "image"] });
  expect(byId.get("proxy/cached-store-model")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("unknown-plain-7b")).toMatchObject({ reasoning: false, input: ["text"] });
  expect(byId.get("unknown-qwen3-vl-8b")).toMatchObject({ reasoning: true, input: ["text", "image"] });

  // 损坏的 models-store.json 应安全回退内置目录
  await writeFile(join(agentDir, "models-store.json"), "{corrupt-json");
  const fallbackRes = await discoverApp.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://openrouter.ai/api/v1",
      api: "openai-completions",
    }),
  });
  expect(fallbackRes.status).toBe(200);
  const fallbackModels = (await fallbackRes.json() as { models: Array<{ id: string; reasoning?: boolean; input?: string[] }> }).models;
  expect(fallbackModels.find((m) => m.id === "my-proxy/deepseek-flash")).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
  });

  // 直接校验 resolveDiscoveredCapabilities 忽略非 OpenRouter 未核实字段
  const emptyCatalog = { exact: new Map(), bare: new Map() };
  expect(
    resolveDiscoveredCapabilities(
      { id: "plain-model", supports_vision: true, capabilities: { vision: true, reasoning: true } },
      "plain-model",
      emptyCatalog,
    ),
  ).toEqual({ reasoning: false, input: ["text"] });
});

it("handles empty/non-string/cased OpenRouter capability fields, preserves builtin catalog over stale models-store.json, and normalizes remote /models fields", async () => {
  const catalog = {
    exact: new Map([
      ["catalog-vision-reasoner", { reasoning: true, input: ["text" as const, "image" as const] }],
    ]),
    bare: new Map([
      ["catalog-vision-reasoner", { reasoning: true, input: ["text" as const, "image" as const] }],
    ]),
  };

  // 1. 空数组与非字符串数组应回退到目录/启发式，不得误判为无推理/纯文本
  expect(
    resolveDiscoveredCapabilities(
      { architecture: { input_modalities: [] }, supported_parameters: [] },
      "catalog-vision-reasoner",
      catalog,
    ),
  ).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(
    resolveDiscoveredCapabilities(
      { architecture: { input_modalities: [null, 123, "  "] }, supported_parameters: [null, 42, ""] },
      "catalog-vision-reasoner",
      catalog,
    ),
  ).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(
    resolveDiscoveredCapabilities(
      { architecture: { input_modalities: [] }, supported_parameters: [] },
      "qwen3-vl-32b",
      { exact: new Map(), bare: new Map() },
    ),
  ).toEqual({ reasoning: true, input: ["text", "image"] });

  // 2. 大小写与前后空白归一化
  expect(
    resolveDiscoveredCapabilities(
      { architecture: { input_modalities: [" TEXT ", "IMAGE"] }, supported_parameters: [" Reasoning "] },
      "plain-model",
      { exact: new Map(), bare: new Map() },
    ),
  ).toEqual({ reasoning: true, input: ["text", "image"] });
  expect(
    resolveDiscoveredCapabilities(
      { architecture: { input_modalities: ["TEXT"] }, supported_parameters: ["TEMPERATURE"] },
      "catalog-vision-reasoner",
      catalog,
    ),
  ).toEqual({ reasoning: false, input: ["text"] });

  // 3. models-store.json 含过期条目与单维度条目时：不覆盖/不抹除内置目录已有能力，可按维度合并目录外新模型
  await writeFile(
    join(agentDir, "models-store.json"),
    JSON.stringify({
      stale: {
        checkedAt: Date.now() - 86_400_000,
        models: [
          { id: "deepseek-flash", reasoning: false },
          { id: "gpt-4.1", reasoning: true, input: ["text"] },
          { id: "cached-partial-model", reasoning: true },
          { id: "cached-partial-model", input: ["text", "image"] },
        ],
      },
    }),
  );

  const discoverApp = settingsRoutes({
    agentDir,
    cwd,
    cliPath,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "proxy/deepseek-flash" },
            { id: "proxy/gpt-4.1" },
            { id: "cached-partial-model" },
            { id: "", name: " models/gemini-2.5-pro ", display_name: "", displayName: "Gemini 2.5 Pro" },
            "  models/gemini-2.5-flash  ",
            { id: "   ", name: "   " },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch,
  });

  const res = await discoverApp.request("/api/settings/models/providers/discover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: "https://proxy.example/v1",
      api: "openai-completions",
    }),
  });
  expect(res.status).toBe(200);
  const payload = await res.json() as {
    models: Array<{ id: string; name?: string; reasoning?: boolean; input?: string[] }>;
  };
  const byId = new Map(payload.models.map((m) => [m.id, m]));

  // 内置目录能力不受过期 models-store.json 覆盖或抹除
  expect(byId.get("proxy/deepseek-flash")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  expect(byId.get("proxy/gpt-4.1")).toMatchObject({ reasoning: false, input: ["text", "image"] });
  // 目录外新模型的多条单维度缓存条目按维度合并
  expect(byId.get("cached-partial-model")).toMatchObject({ reasoning: true, input: ["text", "image"] });
  // 远端 /models 字段归一化与回退
  expect(byId.get("gemini-2.5-pro")).toMatchObject({
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    reasoning: true,
    input: ["text", "image"],
  });
  expect(byId.get("gemini-2.5-flash")).toMatchObject({
    id: "gemini-2.5-flash",
    reasoning: true,
    input: ["text", "image"],
  });
  expect(payload.models).toHaveLength(5);
});

it.each([
  { baseUrl: "file:///tmp/models" },
  { api: "unsupported" },
])("keeps the existing preset credential when rejecting %j", async (invalidOverride) => {
  const authPath = join(agentDir, "auth.json");
  const original = JSON.stringify({ deepseek: { type: "api_key", key: "original-key" } });
  await writeFile(authPath, original);

  const response = await put("models/providers/deepseek", { ...invalidOverride, apiKey: "replacement-key" });

  expect(response.status).toBe(400);
  expect(await readFile(authPath, "utf8")).toBe(original);
});

it("keeps the existing preset credential when saving its model overrides fails", async () => {
  const authPath = join(agentDir, "auth.json");
  const original = JSON.stringify({ deepseek: { type: "api_key", key: "original-key" } });
  await writeFile(authPath, original);
  await writeFile(join(agentDir, "models.json"), "{");

  await expect(saveModelProvider(agentDir, cwd, "update", "deepseek", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "replacement-key",
  })).rejects.toThrow(SyntaxError);

  expect(await readFile(authPath, "utf8")).toBe(original);
});

it("keeps a preset credential from models.json when saving its replacement to auth.json fails", async () => {
  const original = { providers: { deepseek: { apiKey: "original-key" } } };
  const modelsPath = join(agentDir, "models.json");
  await writeFile(modelsPath, JSON.stringify(original));
  await writeFile(join(agentDir, "auth.json"), "{");

  await expect(saveModelProvider(agentDir, cwd, "update", "deepseek", {
    baseUrl: "https://example.invalid/v1",
    apiKey: "replacement-key",
  })).rejects.toThrow(SyntaxError);

  expect(JSON.parse(await readFile(modelsPath, "utf8"))).toEqual(original);
});

it("supports creating, reading config, updating and deleting MCP servers across global and trusted project scopes", async () => {
  app = projectSettings(true);

  // 创建全局 HTTP MCP 服务
  const createdGlobal = await app.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "ers",
      scope: "global",
      transport: "http",
      url: "http://127.0.0.1:65530/mcp",
      headers: { Authorization: "Bearer secret-ers-token" },
      exposure: "deferred",
      timeout: 300,
    }),
  });
  expect(createdGlobal.status).toBe(201);

  // 创建项目级 Stdio MCP 服务
  const createdProject = await app.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "local-fs",
      scope: "project",
      projectId: "selected",
      transport: "stdio",
      command: "npx",
      args: ["-y", "demo-mcp"],
      env: { API_TOKEN: "secret-env-token" },
    }),
  });
  expect(createdProject.status).toBe(201);

  // 读取配置列表不应泄露密钥值
  const configRes = await app.request("/api/settings/mcp/config?projectId=selected");
  expect(configRes.status).toBe(200);
  const cfg = await configRes.json() as {
    canWriteProject: boolean;
    servers: Array<{ name: string; scope: string; transport: string; headerKeys: string[]; envKeys: string[] }>;
  };
  expect(cfg.canWriteProject).toBe(true);
  expect(cfg.servers).toContainEqual(
    expect.objectContaining({ name: "ers", scope: "global", transport: "http", headerKeys: ["Authorization"] }),
  );
  expect(cfg.servers).toContainEqual(
    expect.objectContaining({ name: "local-fs", scope: "project", transport: "stdio", envKeys: ["API_TOKEN"] }),
  );
  expect(JSON.stringify(cfg)).not.toContain("secret-ers-token");
  expect(JSON.stringify(cfg)).not.toContain("secret-env-token");

  // 编辑全局 MCP 时留空原请求头应保留旧密钥
  const edited = await app.request("/api/settings/mcp/servers/ers", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId: "selected",
      transport: "http",
      url: "http://127.0.0.1:65531/mcp",
      headers: { Authorization: "" },
      timeout: 120,
    }),
  });
  expect(edited.status).toBe(200);
  const savedGlobal = JSON.parse(await readFile(globalMcp(), "utf8"));
  expect(savedGlobal.mcpServers.ers.url).toBe("http://127.0.0.1:65531/mcp");
  expect(savedGlobal.mcpServers.ers.headers).toEqual({ Authorization: "Bearer secret-ers-token" });

  // 删除项目级 MCP
  const delRes = await app.request("/api/settings/mcp/servers/local-fs?projectId=selected", { method: "DELETE" });
  expect(delRes.status).toBe(204);
  const savedProject = JSON.parse(await readFile(projectMcp(), "utf8"));
  expect(savedProject.mcpServers["local-fs"]).toBeUndefined();

  // 未信任项目拒绝写入项目级 MCP
  const untrustedApp = projectSettings(false);
  const denied = await untrustedApp.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "blocked",
      scope: "project",
      projectId: "selected",
      transport: "http",
      url: "http://127.0.0.1:9000/mcp",
    }),
  });
  expect(denied.status).toBe(403);
});

it("reads, updates, clears and validates global map settings with env fallback", async () => {
  const previousEnv = process.env.RSPI_TIANDITU_TOKEN;
  delete process.env.RSPI_TIANDITU_TOKEN;
  const changes: unknown[] = [];
  const notifiedApp = settingsRoutes({
    agentDir,
    cwd,
    cliPath,
    notify: (change) => changes.push(change),
  });
  const putMap = (value: unknown) =>
    notifiedApp.request("/api/settings/map", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });

  try {
    // 默认状态
    expect(await (await notifiedApp.request("/api/settings/map")).json()).toEqual({
      tiandituToken: null,
      tiandituTokenSource: "none",
      tiandituStyle: "img",
    });

    // 环境变量兜底
    process.env.RSPI_TIANDITU_TOKEN = "env-tdt-token";
    expect(await (await notifiedApp.request("/api/settings/map")).json()).toEqual({
      tiandituToken: "env-tdt-token",
      tiandituTokenSource: "env",
      tiandituStyle: "img",
    });

    // 保存自定义 Key 与默认样式，保留已有全局配置字段
    const rspiPath = join(agentDir, "rspi.json");
    await writeFile(rspiPath, JSON.stringify({ language: "zh-CN" }));
    const saved = await putMap({ tiandituToken: "  my-tdt-key-123  ", tiandituStyle: "vec" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      tiandituToken: "my-tdt-key-123",
      tiandituTokenSource: "config",
      tiandituStyle: "vec",
    });
    expect(JSON.parse(await readFile(rspiPath, "utf8"))).toEqual({
      language: "zh-CN",
      map: { tiandituStyle: "vec", tiandituToken: "my-tdt-key-123" },
    });

    // 局部更新样式时保留已保存 Key
    const styleOnly = await putMap({ tiandituStyle: "img" });
    expect(styleOnly.status).toBe(200);
    expect(await styleOnly.json()).toEqual({
      tiandituToken: "my-tdt-key-123",
      tiandituTokenSource: "config",
      tiandituStyle: "img",
    });

    // 清除已保存 Key 后回落到环境变量
    const cleared = await putMap({ tiandituToken: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({
      tiandituToken: "env-tdt-token",
      tiandituTokenSource: "env",
      tiandituStyle: "img",
    });
    expect(JSON.parse(await readFile(rspiPath, "utf8"))).toEqual({
      language: "zh-CN",
      map: { tiandituStyle: "img" },
    });

    // 无环境变量时回落为 none
    delete process.env.RSPI_TIANDITU_TOKEN;
    expect(await (await notifiedApp.request("/api/settings/map")).json()).toEqual({
      tiandituToken: null,
      tiandituTokenSource: "none",
      tiandituStyle: "img",
    });

    // 非法输入返回 400
    expect((await putMap({})).status).toBe(400);
    expect((await putMap({ extra: true })).status).toBe(400);
    expect((await putMap({ tiandituToken: "has space" })).status).toBe(400);
    expect((await putMap({ tiandituToken: 123 })).status).toBe(400);
    expect((await putMap({ tiandituStyle: "ter" })).status).toBe(400);

    // 校验广播事件
    expect(changes).toEqual([
      { customType: "rspi-settings", data: { section: "map" } },
      { customType: "rspi-settings", data: { section: "map" } },
      { customType: "rspi-settings", data: { section: "map" } },
    ]);
  } finally {
    if (previousEnv === undefined) delete process.env.RSPI_TIANDITU_TOKEN;
    else process.env.RSPI_TIANDITU_TOKEN = previousEnv;
  }
});

it("applies map settings saved in a global config with a UTF-8 BOM", async () => {
  const path = join(agentDir, "rspi.json");
  await writeFile(path, '\uFEFF{"language":"en","map":{"tiandituToken":"old-key"}}');
  const token = { tiandituToken: "new-key", tiandituTokenSource: "config" };

  const before = await app.request("/api/settings/map");
  expect(await before.json()).toEqual({ ...token, tiandituToken: "old-key", tiandituStyle: "img" });

  const updated = await put("map", { tiandituToken: "new-key", tiandituStyle: "vec" });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toEqual({ ...token, tiandituStyle: "vec" });
  expect(await (await app.request("/api/settings/map")).json()).toEqual({
    ...token,
    tiandituStyle: "vec",
  });
  const written = await readFile(path, "utf8");
  expect(written.startsWith("\uFEFF")).toBe(true);
  expect(JSON.parse(written.slice(1))).toEqual({
    language: "en",
    map: { tiandituToken: "new-key", tiandituStyle: "vec" },
  });
});

it.each([
  '{"language":false}',
  "{",
  '{"transfer":{"servers":{}}}',
  '{"permissions":{"rules":[],"bashAllowlist":[],"uploadConfirmBytes":10}}',
])("rejects global config saves with 409 when global rspi.json is invalid or has legacy fields: %s", async (original) => {
  const path = join(agentDir, "rspi.json");
  await writeFile(path, original);

  const mapRes = await put("map", { tiandituToken: "new-key", tiandituStyle: "vec" });
  expect(mapRes.status).toBe(409);
  expect(await mapRes.text()).toContain("全局配置");

  const agentRes = await put("agent", { memory: { reflectOnSessionEnd: true } });
  expect(agentRes.status).toBe(409);
  expect(await agentRes.text()).toContain("全局配置");

  // Saving permissions replaces `permissions` key, so legacy `transfer` / malformed JSON / invalid `language` still returns 409.
  if (!original.includes("uploadConfirmBytes")) {
    const permRes = await put("permissions", { rules: [], bashAllowlist: ["ls"] });
    expect(permRes.status).toBe(409);
    expect(await permRes.text()).toContain("全局配置");
  }

  expect(await readFile(path, "utf8")).toBe(original);
});

it("rejects MCP namespace clashes, supports PUT editing of project stdio servers, blocks extension edits, and surfaces listMcp 502/503", async () => {
  app = projectSettings(true);

  // 1. 命名空间碰撞：my-srv 与 my_srv -> 409
  const first = await app.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "my-srv", scope: "global", transport: "http", url: "http://127.0.0.1:65520/mcp" }),
  });
  expect(first.status).toBe(201);
  const clash = await app.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "my_srv", scope: "global", transport: "http", url: "http://127.0.0.1:65521/mcp" }),
  });
  expect(clash.status).toBe(409);
  expect(await clash.text()).toContain("命名空间冲突");

  // 2. 创建并 PUT 编辑项目级 stdio 服务，留空 env 值保留原密钥
  const createdProj = await app.request("/api/settings/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "proj-stdio",
      scope: "project",
      projectId: "selected",
      transport: "stdio",
      command: "node",
      args: ["old.js"],
      env: { TOKEN: "keep-secret", DROP_ME: "bye" },
    }),
  });
  expect(createdProj.status).toBe(201);

  const editedProj = await app.request("/api/settings/mcp/servers/proj-stdio", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId: "selected",
      transport: "stdio",
      command: "npx",
      args: ["-y", "new-pkg"],
      env: { TOKEN: "", DROP_ME: null },
    }),
  });
  expect(editedProj.status).toBe(200);
  const savedProj = JSON.parse(await readFile(projectMcp(), "utf8"));
  expect(savedProj.mcpServers["proj-stdio"]).toMatchObject({
    command: "npx",
    args: ["-y", "new-pkg"],
    env: { TOKEN: "keep-secret" },
  });
  expect(savedProj.mcpServers["proj-stdio"].env.DROP_ME).toBeUndefined();

  // 3. listMcp 坏 JSON 502 / 中止 503
  const badJsonCli = join(agentDir, "bad-cli.mjs");
  await writeFile(badJsonCli, 'console.log("not-json");');
  const app502 = settingsRoutes({ agentDir, cwd, cliPath: badJsonCli });
  expect((await app502.request("/api/settings/mcp")).status).toBe(502);

  const slowCli = join(agentDir, "slow-cli.mjs");
  await writeFile(slowCli, "setTimeout(() => {}, 5000);");
  const ac = new AbortController();
  ac.abort();
  const app503 = settingsRoutes({ agentDir, cwd, cliPath: slowCli, shutdown: ac.signal });
  expect((await app503.request("/api/settings/mcp")).status).toBe(503);

  // 未信任项目不可修改项目级 stdio 服务，也看不到项目内 mcp.json
  const untrusted = projectSettings(false);
  const untrustedCfg = await (await untrusted.request("/api/settings/mcp/config?projectId=selected")).json() as { canWriteProject: boolean; servers: Array<{ name: string }> };
  expect(untrustedCfg.canWriteProject).toBe(false);
  expect(untrustedCfg.servers.some((s) => s.name === "proj-stdio")).toBe(false);
  expect((await untrusted.request("/api/settings/mcp/servers/proj-stdio", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId: "selected", transport: "stdio", command: "node" }),
  })).status).toBe(404);
});

it("rejects PUT and DELETE with 400 when MCP server scope is extension", async () => {
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  try {
    vi.resetModules();
    vi.doMock("./pi-mcp.js", async () => {
      const actual = await vi.importActual<typeof import("./pi-mcp.js")>("./pi-mcp.js");
      return {
        ...actual,
        loadMcpConfig: vi.fn(async () => ({
          servers: [
            {
              name: "ext-srv",
              scope: "extension" as const,
              source: join(agentDir, "mcp.json"),
              enabled: true,
              config: { url: "http://127.0.0.1:65530/mcp" },
            },
          ],
          errors: [],
        })),
      };
    });

    const { settingsRoutes: mockedSettingsRoutes } = await import("./settings.js");
    const mockedApp = mockedSettingsRoutes({
      agentDir,
      cwd: agentDir,
      cliPath,
      resolveProject: async (id) => {
        if (id !== "selected") throw new HTTPException(404, { message: "项目不存在" });
        return { rootPath: cwd, trusted: true };
      },
    });

    const editRes = await mockedApp.request("/api/settings/mcp/servers/ext-srv", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "selected", transport: "http", url: "http://127.0.0.1:65531/mcp" }),
    });
    expect(editRes.status).toBe(400);
    expect(await editRes.text()).toContain("扩展内置注册的 MCP 服务无法在此编辑");

    const deleteRes = await mockedApp.request("/api/settings/mcp/servers/ext-srv?projectId=selected", {
      method: "DELETE",
    });
    expect(deleteRes.status).toBe(400);
    expect(await deleteRes.text()).toContain("扩展内置注册的 MCP 服务无法删除");
  } finally {
    vi.doUnmock("./pi-mcp.js");
    vi.resetModules();
  }
});

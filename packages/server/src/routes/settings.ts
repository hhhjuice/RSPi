import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  isValidGlobalConfig,
  loadConfig,
  RspiConfigSchema,
  STATIC_TOOL_CATALOG,
  TiandituStyleSchema,
  type TiandituStyle,
  type ToolCatalogEntry,
} from "@rspi/core";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "../files/paths.js";
import { agentRoutes } from "./agents.js";
import { jsonObject, updateJson } from "./json-store.js";
import {
  deleteModelProvider,
  discoverRemoteModels,
  getModelSettingsPayload,
  isThinkingLevel,
  saveModelProvider,
  type ProviderWriteInput,
} from "./model-providers.js";
import { loadMcpConfig, mcpProbeTrust, validateMcpServerConfig } from "./pi-mcp.js";
import { skillRoutes } from "./skills.js";

interface SettingsOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string;
  cliPath: string;
  cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
  shutdown?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const RESERVED_MCP_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const MCP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const mcpNamespace = (name: string) => name.replace(/-/g, "_");
const mcpRelativePath = join(".pi", "mcp.json");

function validateMcpName(name: unknown): string {
  if (typeof name !== "string" || !MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) {
    throw new HTTPException(400, { message: "MCP 服务名称无效，仅支持字母、数字及 . _ -" });
  }
  return name;
}

function mergeSecretRecord(
  existing: Record<string, string> | undefined,
  incoming: unknown,
  label: string,
): Record<string, string> | undefined {
  if (incoming === undefined) return existing;
  if (!object(incoming)) throw new HTTPException(400, { message: `${label}格式无效` });
  const next: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const key = rawKey.trim();
    if (!key || RESERVED_MCP_NAMES.has(key)) continue;
    if (rawVal === null) continue;
    if (typeof rawVal !== "string") throw new HTTPException(400, { message: `${label}「${key}」的值必须是字符串` });
    if (rawVal === "") {
      if (existing && Object.hasOwn(existing, key)) next[key] = existing[key];
    } else {
      next[key] = rawVal;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

async function buildMcpEntry(
  name: string,
  body: Record<string, unknown>,
  scope: "global" | "project",
  existing?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const transport = body.transport;
  if (transport !== "http" && transport !== "stdio") {
    throw new HTTPException(400, { message: "连接类型必须为 http 或 stdio" });
  }
  const entry: Record<string, unknown> = {};
  if (typeof body.enabled === "boolean") {
    entry.enabled = body.enabled;
  } else if (typeof existing?.enabled === "boolean") {
    entry.enabled = existing.enabled;
  }
  if (typeof body.description === "string" && body.description.trim()) {
    entry.description = body.description.trim();
  }
  if (typeof body.exposure === "string" && body.exposure.trim()) {
    entry.exposure = body.exposure.trim();
  }
  if (body.timeout !== undefined && body.timeout !== null && body.timeout !== "") {
    if (typeof body.timeout !== "number" || !Number.isFinite(body.timeout) || body.timeout <= 0) {
      throw new HTTPException(400, { message: "超时时间必须为正数（秒）" });
    }
    entry.timeout = Math.round(body.timeout);
  }

  if (transport === "http") {
    if (typeof body.url !== "string" || !body.url.trim()) {
      throw new HTTPException(400, { message: "远程 HTTP 连接必须提供服务地址" });
    }
    entry.url = body.url.trim();
    const existingHeaders = object(existing?.headers) ? (existing.headers as Record<string, string>) : undefined;
    const headers = mergeSecretRecord(existingHeaders, body.headers, "请求头");
    if (headers) entry.headers = headers;
  } else {
    if (typeof body.command !== "string" || !body.command.trim()) {
      throw new HTTPException(400, { message: "本地命令连接必须提供启动命令" });
    }
    entry.command = body.command.trim();
    if (body.args !== undefined) {
      if (!Array.isArray(body.args) || !body.args.every((item) => typeof item === "string")) {
        throw new HTTPException(400, { message: "命令参数必须是字符串数组" });
      }
      const args = body.args.map((item) => item.trim()).filter(Boolean);
      if (args.length > 0) entry.args = args;
    }
    if (typeof body.cwd === "string" && body.cwd.trim()) {
      entry.cwd = body.cwd.trim();
    }
    const existingEnv = object(existing?.env) ? (existing.env as Record<string, string>) : undefined;
    const env = mergeSecretRecord(existingEnv, body.env, "环境变量");
    if (env) entry.env = env;
  }

  const validated = await validateMcpServerConfig(name, entry);
  if (typeof validated === "string") {
    throw new HTTPException(400, { message: validated });
  }
  if (scope === "project" && "url" in validated && validated.auth) {
    throw new HTTPException(400, { message: "项目级 MCP 配置不支持绑定提供商认证" });
  }
  return entry;
}

async function existingProjectPath(rootPath: string, path: string, directory: boolean) {
  const canonical = await resolveAllowedFile(rootPath, path).catch((error: unknown) => {
    if (error instanceof HTTPException && error.status === 404) return undefined;
    throw error;
  });
  if (!canonical) {
    const unresolved = await lstat(join(rootPath, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") fileError(error);
    });
    if (unresolved) throw new HTTPException(403, { message: "项目 MCP 配置路径无法验证" });
    return undefined;
  }
  const info = await stat(canonical).catch(fileError);
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new HTTPException(409, { message: "项目 MCP 配置路径类型无效" });
  }
  return canonical;
}

const unknownMcp = () => new HTTPException(404, { message: "未知的 MCP 服务" });
const mcpScopeChanged = () => new HTTPException(409, { message: "MCP 配置范围已改变，请重试" });

async function canonicalMcpFile(path: string) {
  const canonical = await realpath(path).catch(fileError);
  if (!(await stat(canonical).catch(fileError)).isFile()) {
    throw new HTTPException(409, { message: "MCP 配置必须为普通文件" });
  }
  return canonical;
}

async function listMcp(
  { agentDir, cliPath, shutdown }: SettingsOptions,
  cwd: string,
  requestSignal: AbortSignal,
  projectTrusted?: boolean,
) {
  const trust = projectTrusted === undefined ? undefined : mcpProbeTrust(cwd, projectTrusted);
  const signal = shutdown ? AbortSignal.any([shutdown, requestSignal]) : requestSignal;
  const stdout = await new Promise<string>((accept, reject) => {
    execFile(process.execPath, [...(trust?.args ?? []), resolve(cliPath), "mcp", "list", "--json"], {
      cwd, env: { ...process.env, ...trust?.env, PI_CODING_AGENT_DIR: agentDir },
      signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => {
      // Pi returns exit code 1 with a complete status report when a server is offline.
      if (signal.aborted) reject(new HTTPException(503, { message: "MCP 状态查询已结束" }));
      else if (error && error.code !== 1) reject(new HTTPException(502, { message: "MCP 状态查询失败" }));
      else accept(stdout);
    });
  });
  try {
    const report = JSON.parse(stdout);
    if (!Array.isArray(report.servers) || !Array.isArray(report.errors)) throw new Error();
    const servers = report.servers.map((server: unknown) => {
      if (!object(server) || typeof server.name !== "string" || typeof server.enabled !== "boolean" ||
          typeof server.state !== "string" || !Array.isArray(server.tools) ||
          !server.tools.every(tool => typeof tool === "string")) throw new Error();
      const { name, enabled, state, tools } = server;
      return { name, enabled, state, tools };
    });
    return { servers, errorCount: report.errors.length };
  } catch {
    throw new HTTPException(502, { message: "MCP 状态响应无效" });
  }
}

export function settingsRoutes(options: SettingsOptions): Hono {
  const { agentDir, cwd } = options;
  const globalMcp = join(agentDir, "mcp.json");
  const app = new Hono();
  async function modelSettings() {
    const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    });
    const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    return { runtime, settings };
  }

  async function mcpProject(projectId: string) {
    if (!options.resolveProject) throw new HTTPException(404, { message: "项目不存在" });
    const project = await options.resolveProject(projectId);
    const rootPath = await realpath(project.rootPath).catch(fileError);
    if (rootPath !== project.rootPath) {
      throw new HTTPException(403, { message: "项目根目录已改变" });
    }
    const trusted = project.trusted === true;
    const directory = trusted ? await existingProjectPath(rootPath, ".pi", true) : undefined;
    const file = directory ? await existingProjectPath(rootPath, mcpRelativePath, false) : undefined;
    return { rootPath, trusted, directory, file };
  }

  function ensureCurrentTrust(project: { rootPath: string; trusted: boolean }) {
    if (options.projectTrusted && options.projectTrusted(project.rootPath) !== project.trusted) {
      throw mcpScopeChanged();
    }
  }

  async function mcpSelection(name: string, project: Awaited<ReturnType<typeof mcpProject>>) {
    const { servers } = await loadMcpConfig({ agentDir, cwd: project.rootPath, projectTrusted: project.trusted });
    const entry = servers.find(server => server.name === name);
    if (!entry) throw unknownMcp();
    const source = entry.override ?? entry.source;
    const local = entry.override !== undefined || entry.scope === "project";
    const canonical = local ? project.file : await canonicalMcpFile(globalMcp);
    if (!canonical || source !== (local ? join(project.rootPath, mcpRelativePath) : globalMcp)) {
      throw mcpScopeChanged();
    }
    return { ...project, local, canonical, scope: entry.scope };
  }

  async function validateMcpSelection(name: string, projectId: string, initial: Awaited<ReturnType<typeof mcpSelection>>) {
    const selection = async () => {
      const project = await mcpProject(projectId);
      if (project.rootPath !== initial.rootPath || project.trusted !== initial.trusted ||
          project.directory !== initial.directory || project.file !== initial.file) {
        throw mcpScopeChanged();
      }
      return mcpSelection(name, project);
    };
    const current = await selection().catch((error: unknown) => {
      if (error instanceof HTTPException && [403, 404, 409].includes(error.status)) throw mcpScopeChanged();
      throw error;
    });
    if (current.local !== initial.local || current.canonical !== initial.canonical || current.scope !== initial.scope) {
      throw mcpScopeChanged();
    }
  }

  async function writableMcpTarget(scope: "global" | "project", projectId?: string) {
    if (scope === "global") {
      const existing = await canonicalMcpFile(globalMcp).catch((error: unknown) => {
        if (error instanceof HTTPException && error.status === 404) return undefined;
        throw error;
      });
      return { path: existing ?? globalMcp, local: false, existing: Boolean(existing) };
    }
    if (!projectId) throw new HTTPException(400, { message: "项目级 MCP 配置需要指定项目" });
    const project = await mcpProject(projectId);
    ensureCurrentTrust(project);
    if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再写入项目级 MCP 配置" });
    const piDir = await ensureProjectDirectory(project.rootPath, ".pi");
    const targetPath = project.file ?? join(piDir, "mcp.json");
    return { path: targetPath, local: true, existing: Boolean(project.file), project };
  }

  app.get("/api/settings/models", async (c) => {
    return c.json(await getModelSettingsPayload(agentDir, cwd));
  });
  app.put("/api/settings/models", async (c) => {
    const body = await jsonObject(c);
    const allowedKeys = new Set(["provider", "modelId", "thinkingLevel"]);
    if (Object.keys(body).length === 0 || Object.keys(body).some((k) => !allowedKeys.has(k))) {
      throw new HTTPException(400, { message: "无效的模型设置参数" });
    }
    const hasProvider = Object.hasOwn(body, "provider");
    const hasModelId = Object.hasOwn(body, "modelId");
    const hasThinking = Object.hasOwn(body, "thinkingLevel");
    if (hasProvider !== hasModelId) {
      throw new HTTPException(400, { message: "需要同时提供 provider 和 modelId" });
    }
    if (hasProvider && (typeof body.provider !== "string" || !body.provider || typeof body.modelId !== "string" || !body.modelId)) {
      throw new HTTPException(400, { message: "需要 provider 和 modelId" });
    }
    if (hasThinking && !isThinkingLevel(body.thinkingLevel)) {
      throw new HTTPException(400, { message: "无效的思考强度级别" });
    }

    const { settings } = await modelSettings();
    if (hasProvider) {
      const payload = await getModelSettingsPayload(agentDir, cwd);
      const exists = payload.models.some((m) => m.provider === body.provider && m.id === body.modelId);
      if (!exists) throw new HTTPException(400, { message: "未知或未添加的模型" });
      settings.setDefaultModelAndProvider(body.provider as string, body.modelId as string);
    }
    if (hasThinking) {
      settings.setDefaultThinkingLevel(body.thinkingLevel as import("@rspi/protocol").ThinkingLevel);
    }
    await settings.flush();
    if (settings.drainErrors().some(error => error.scope === "global")) {
      throw new HTTPException(500, { message: "写入全局模型设置失败" });
    }
    options.notify?.({ customType: "rspi-settings", data: { section: "models" } });
    return c.json({
      ...(hasProvider ? { provider: body.provider as string, modelId: body.modelId as string } : {}),
      ...(hasThinking ? { thinkingLevel: body.thinkingLevel } : {}),
    });
  });

  app.post("/api/settings/models/providers", async (c) => {
    const body = await jsonObject(c);
    const result = await saveModelProvider(agentDir, cwd, "create", body.id, body as ProviderWriteInput);
    options.notify?.({ customType: "rspi-settings", data: { section: "models" } });
    options.onConfigChanged?.("models");
    return c.json(result, 201);
  });

  app.put("/api/settings/models/providers/:id", async (c) => {
    const body = await jsonObject(c);
    const result = await saveModelProvider(agentDir, cwd, "update", c.req.param("id"), body as ProviderWriteInput);
    options.notify?.({ customType: "rspi-settings", data: { section: "models" } });
    options.onConfigChanged?.("models");
    return c.json(result);
  });

  app.delete("/api/settings/models/providers/:id", async (c) => {
    const result = await deleteModelProvider(agentDir, cwd, c.req.param("id"));
    options.notify?.({ customType: "rspi-settings", data: { section: "models" } });
    options.onConfigChanged?.("models");
    return c.json(result);
  });

  app.post("/api/settings/models/providers/discover", async (c) => {
    const body = await jsonObject(c);
    return c.json(await discoverRemoteModels(agentDir, body, c.req.raw.signal, options.fetchImpl));
  });

  app.get("/api/settings/mcp/config", async (c) => {
    const projectId = c.req.query("projectId");
    let rootPath = cwd;
    let trusted = false;
    if (projectId !== undefined) {
      const project = await mcpProject(projectId);
      ensureCurrentTrust(project);
      rootPath = project.rootPath;
      trusted = project.trusted;
    }
    const loaded = await loadMcpConfig({ agentDir, cwd: rootPath, projectTrusted: trusted });
    const servers = loaded.servers.map((entry) => {
      const cfg = entry.config as unknown as Record<string, unknown>;
      const isHttp = typeof cfg.url === "string";
      const scope = entry.override !== undefined ? "project" : (entry.scope ?? "global");
      return {
        name: entry.name,
        enabled: cfg.enabled !== false,
        scope,
        editable: entry.scope !== "extension" && entry.override === undefined,
        transport: isHttp ? ("http" as const) : ("stdio" as const),
        ...(isHttp ? { url: cfg.url as string } : {}),
        ...(!isHttp && typeof cfg.command === "string" ? { command: cfg.command } : {}),
        ...(!isHttp && Array.isArray(cfg.args) ? { args: cfg.args.filter((a): a is string => typeof a === "string") } : {}),
        ...(!isHttp && typeof cfg.cwd === "string" ? { cwd: cfg.cwd } : {}),
        ...(typeof cfg.description === "string" ? { description: cfg.description } : {}),
        ...(typeof cfg.exposure === "string" ? { exposure: cfg.exposure } : {}),
        ...(typeof cfg.timeout === "number" ? { timeout: cfg.timeout } : {}),
        headerKeys: object(cfg.headers) ? Object.keys(cfg.headers) : [],
        envKeys: object(cfg.env) ? Object.keys(cfg.env) : [],
      };
    });
    return c.json({ servers, canWriteProject: Boolean(projectId && trusted) });
  });

  app.get("/api/settings/mcp", async (c) => {
    const projectId = c.req.query("projectId");
    if (projectId === undefined) return c.json(await listMcp(options, cwd, c.req.raw.signal));
    const project = await mcpProject(projectId);
    ensureCurrentTrust(project);
    return c.json(await listMcp(options, project.rootPath, c.req.raw.signal, project.trusted));
  });
  app.put("/api/settings/mcp", async (c) => {
    const body = await jsonObject(c);
    const { name, enabled, projectId } = body;
    if (Object.keys(body).some(k => k !== "name" && k !== "enabled" && k !== "projectId") ||
        typeof name !== "string" || !name || typeof enabled !== "boolean" ||
        (projectId !== undefined && (typeof projectId !== "string" || !projectId))) {
      throw new HTTPException(400, { message: "需要服务名称和 enabled 布尔值" });
    }
    const selection = projectId === undefined ? undefined : await mcpSelection(name, await mcpProject(projectId));
    const canonical = selection?.canonical ?? await canonicalMcpFile(globalMcp);
    const validate = projectId !== undefined && selection
      ? () => validateMcpSelection(name, projectId, selection)
      : async () => {
        if (await canonicalMcpFile(globalMcp).catch(() => undefined) !== canonical) throw mcpScopeChanged();
      };
    await updateJson<Record<string, unknown>>(canonical, {}, current => {
      const servers = object(current) ? current.mcpServers : undefined;
      if (!object(servers) || !Object.hasOwn(servers, name)) {
        throw selection ? mcpScopeChanged() : unknownMcp();
      }
      const server = servers[name];
      if (!object(server)) throw new HTTPException(409, { message: "MCP 服务配置无效" });
      return { ...current, mcpServers: { ...servers, [name]: { ...server, enabled } } };
    }, { validate, beforeReplace: selection && (() => ensureCurrentTrust(selection)) });
    options.notify?.({ customType: "rspi-settings", data: { section: "mcp" } }, selection?.local ? projectId : undefined);
    options.onConfigChanged?.("mcp", selection?.local ? projectId : undefined);
    return c.json({ name, enabled });
  });

  app.post("/api/settings/mcp/servers", async (c) => {
    const body = await jsonObject(c);
    const name = validateMcpName(body.name);
    const scope = body.scope === "project" ? "project" : "global";
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const target = await writableMcpTarget(scope, projectId);
    const entry = await buildMcpEntry(name, body, scope);

    const guard = target.existing
      ? {
          validate: async () => {
            if (target.local && projectId && target.project) {
              const refreshed = await mcpProject(projectId);
              ensureCurrentTrust(refreshed);
              if (!refreshed.trusted || refreshed.file !== target.path) throw mcpScopeChanged();
            } else if (!target.local) {
              if (await canonicalMcpFile(globalMcp).catch(() => undefined) !== target.path) throw mcpScopeChanged();
            }
          },
          beforeReplace: target.project ? () => ensureCurrentTrust(target.project!) : undefined,
        }
      : undefined;

    await updateJson<Record<string, unknown>>(
      target.path,
      { autoEnableCodemode: false, mcpServers: {} },
      (current) => {
        if (!object(current)) throw new HTTPException(409, { message: "MCP 配置必须是 JSON 对象" });
        const servers = object(current.mcpServers) ? { ...current.mcpServers } : {};
        if (Object.hasOwn(servers, name)) {
          throw new HTTPException(409, { message: `MCP 服务「${name}」已存在` });
        }
        const clash = Object.keys(servers).find((other) => mcpNamespace(other) === mcpNamespace(name));
        if (clash) {
          throw new HTTPException(409, { message: `服务名称「${name}」与「${clash}」命名空间冲突` });
        }
        servers[name] = entry;
        return { ...current, mcpServers: servers };
      },
      guard,
    );
    options.notify?.({ customType: "rspi-settings", data: { section: "mcp" } }, target.local ? projectId : undefined);
    options.onConfigChanged?.("mcp", target.local ? projectId : undefined);
    return c.json({ name, scope }, 201);
  });

  app.put("/api/settings/mcp/servers/:name", async (c) => {
    const name = validateMcpName(c.req.param("name"));
    const body = await jsonObject(c);
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const selection = projectId === undefined ? undefined : await mcpSelection(name, await mcpProject(projectId));
    if (selection && selection.scope === "extension") {
      throw new HTTPException(400, { message: "扩展内置注册的 MCP 服务无法在此编辑" });
    }
    const canonical = selection?.canonical ?? await canonicalMcpFile(globalMcp);
    const scope: "global" | "project" = selection?.local ? "project" : "global";
    const validate = projectId !== undefined && selection
      ? () => validateMcpSelection(name, projectId, selection)
      : async () => {
        if (await canonicalMcpFile(globalMcp).catch(() => undefined) !== canonical) throw mcpScopeChanged();
      };

    // Read existing entry first so buildMcpEntry can validate async while preserving untouched secrets.
    let existingEntry: Record<string, unknown> | undefined;
    const loaded = await loadMcpConfig({
      agentDir,
      cwd: selection?.rootPath ?? cwd,
      projectTrusted: selection?.trusted ?? false,
    });
    const matched = loaded.servers.find((s) => s.name === name);
    if (matched && object(matched.config)) existingEntry = matched.config as unknown as Record<string, unknown>;
    const updatedEntry = await buildMcpEntry(name, body, scope, existingEntry);

    await updateJson<Record<string, unknown>>(canonical, {}, (current) => {
      const servers = object(current) ? current.mcpServers : undefined;
      if (!object(servers) || !Object.hasOwn(servers, name)) {
        throw selection ? mcpScopeChanged() : unknownMcp();
      }
      return { ...current, mcpServers: { ...servers, [name]: updatedEntry } };
    }, { validate, beforeReplace: selection && (() => ensureCurrentTrust(selection)) });

    options.notify?.({ customType: "rspi-settings", data: { section: "mcp" } }, selection?.local ? projectId : undefined);
    options.onConfigChanged?.("mcp", selection?.local ? projectId : undefined);
    return c.json({ name, scope });
  });

  app.delete("/api/settings/mcp/servers/:name", async (c) => {
    const name = validateMcpName(c.req.param("name"));
    const projectId = c.req.query("projectId");
    const selection = projectId === undefined ? undefined : await mcpSelection(name, await mcpProject(projectId));
    if (selection && selection.scope === "extension") {
      throw new HTTPException(400, { message: "扩展内置注册的 MCP 服务无法删除" });
    }
    const canonical = selection?.canonical ?? await canonicalMcpFile(globalMcp);
    const validate = projectId !== undefined && selection
      ? () => validateMcpSelection(name, projectId, selection)
      : async () => {
        if (await canonicalMcpFile(globalMcp).catch(() => undefined) !== canonical) throw mcpScopeChanged();
      };
    await updateJson<Record<string, unknown>>(canonical, {}, (current) => {
      const servers = object(current) ? current.mcpServers : undefined;
      if (!object(servers) || !Object.hasOwn(servers, name)) {
        throw selection ? mcpScopeChanged() : unknownMcp();
      }
      const nextServers = { ...servers };
      delete nextServers[name];
      return { ...current, mcpServers: nextServers };
    }, { validate, beforeReplace: selection && (() => ensureCurrentTrust(selection)) });

    options.notify?.({ customType: "rspi-settings", data: { section: "mcp" } }, selection?.local ? projectId : undefined);
    options.onConfigChanged?.("mcp", selection?.local ? projectId : undefined);
    return c.body(null, 204);
  });

  app.get("/api/settings/permissions", (c) => {
    const { config } = loadConfig({ agentDir, workspace: cwd });
    return c.json(config.permissions);
  });
  app.put("/api/settings/permissions", async (c) => {
    const permissions = await jsonObject(c);
    if (!Value.Check(RspiConfigSchema.properties.permissions, permissions)) {
      throw new HTTPException(400, { message: "审批规则配置无效" });
    }
    await updateJson<Record<string, unknown>>(join(agentDir, "rspi.json"), {}, (current) => {
      if (!object(current)) throw new HTTPException(409, { message: "全局配置必须是 JSON 对象" });
      const next = { ...current, permissions };
      if (!isValidGlobalConfig(next)) {
        throw new HTTPException(409, { message: "全局配置中存在无效设置，请修正后再保存" });
      }
      return next;
    }).catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        throw new HTTPException(409, { message: "全局配置不是有效的 JSON，请修正后再保存" });
      }
      throw error;
    });
    options.notify?.({customType:"rspi-settings",data:{section:"permissions"}});
    return c.json(permissions);
  });

  function readEffectiveMapSettings() {
    const { config } = loadConfig({ agentDir, workspace: cwd });
    const savedToken = config.map.tiandituToken?.trim() || undefined;
    const envToken = process.env.RSPI_TIANDITU_TOKEN?.trim() || undefined;
    return {
      tiandituToken: savedToken ?? envToken ?? null,
      tiandituTokenSource: savedToken ? ("config" as const) : envToken ? ("env" as const) : ("none" as const),
      tiandituStyle: config.map.tiandituStyle,
    };
  }

  app.get("/api/settings/map", (c) => {
    return c.json(readEffectiveMapSettings());
  });
  app.put("/api/settings/map", async (c) => {
    const body = await jsonObject(c);
    const allowedKeys = new Set(["tiandituToken", "tiandituStyle"]);
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((k) => !allowedKeys.has(k))) {
      throw new HTTPException(400, { message: "无效的地图设置参数" });
    }
    const hasToken = Object.hasOwn(body, "tiandituToken");
    const hasStyle = Object.hasOwn(body, "tiandituStyle");

    let nextToken: string | undefined;
    if (hasToken) {
      if (body.tiandituToken === null) {
        nextToken = undefined;
      } else if (typeof body.tiandituToken === "string") {
        const trimmed = body.tiandituToken.trim();
        if (trimmed.length === 0) {
          nextToken = undefined;
        } else if (trimmed.length > 256 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
          throw new HTTPException(400, { message: "天地图 API Key 格式无效" });
        } else {
          nextToken = trimmed;
        }
      } else {
        throw new HTTPException(400, { message: "天地图 API Key 格式无效" });
      }
    }

    let nextStyle: TiandituStyle | undefined;
    if (hasStyle) {
      if (!Value.Check(TiandituStyleSchema, body.tiandituStyle)) {
        throw new HTTPException(400, { message: "无效的天地图样式" });
      }
      nextStyle = body.tiandituStyle;
    }

    await updateJson<Record<string, unknown>>(join(agentDir, "rspi.json"), {}, (current) => {
      if (!object(current)) throw new HTTPException(409, { message: "全局配置必须是 JSON 对象" });
      const existingMap = object(current.map) ? current.map : {};
      const existingToken =
        typeof existingMap.tiandituToken === "string" && existingMap.tiandituToken.trim()
          ? existingMap.tiandituToken.trim()
          : undefined;
      const effectiveToken = hasToken ? nextToken : existingToken;
      const effectiveStyle: TiandituStyle =
        nextStyle ?? (Value.Check(TiandituStyleSchema, existingMap.tiandituStyle) ? existingMap.tiandituStyle : "img");
      const nextMap: Record<string, unknown> = {
        tiandituStyle: effectiveStyle,
        ...(effectiveToken ? { tiandituToken: effectiveToken } : {}),
      };
      if (!Value.Check(RspiConfigSchema.properties.map, nextMap)) {
        throw new HTTPException(400, { message: "地图配置无效" });
      }
      const next = { ...current, map: nextMap };
      if (!isValidGlobalConfig(next)) {
        throw new HTTPException(409, { message: "全局配置中还有无效设置，请修正后再保存地图设置" });
      }
      return next;
    }).catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        throw new HTTPException(409, { message: "全局配置不是有效的 JSON，请修正后再保存地图设置" });
      }
      throw error;
    });

    options.notify?.({ customType: "rspi-settings", data: { section: "map" } });
    return c.json(readEffectiveMapSettings());
  });
  app.get("/api/settings/tools", async (c) => {
    const projectId = c.req.query("projectId");
    let rootPath = cwd;
    let trusted = false;
    if (projectId !== undefined && projectId !== "") {
      const project = await mcpProject(projectId);
      ensureCurrentTrust(project);
      rootPath = project.rootPath;
      trusted = project.trusted;
    }
    const tools: ToolCatalogEntry[] = [...STATIC_TOOL_CATALOG];
    const seen = new Set(tools.map((item) => item.id));
    const loaded = await loadMcpConfig({ agentDir, cwd: rootPath, projectTrusted: trusted });
    for (const entry of loaded.servers) {
      const id = `mcp__${mcpNamespace(entry.name)}__*`;
      if (seen.has(id)) continue;
      seen.add(id);
      tools.push({
        id,
        label: `${entry.name} 全部工具`,
        group: "mcp",
        server: entry.name,
      });
    }
    return c.json({ tools });
  });

  app.route("/", agentRoutes(options));
  app.route("/", skillRoutes(options));

  return app;
}

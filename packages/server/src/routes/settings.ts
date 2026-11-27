import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadConfig, RspiConfigSchema } from "@rspi/core";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { fileError, resolveAllowedFile } from "../files/paths.js";
import { jsonObject, updateJson } from "./json-store.js";
import { loadMcpConfig, mcpProbeTrust } from "./pi-mcp.js";

interface SettingsOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  agentDir: string;
  cliPath: string;
  cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
  shutdown?: AbortSignal;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const mcpRelativePath = join(".pi", "mcp.json");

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

  app.get("/api/settings/models", async (c) => {
    const { runtime, settings } = await modelSettings();
    const models = runtime.getModels().map(({ provider, id, name, contextWindow, maxTokens, input, reasoning }) =>
      ({ provider, id, name, contextWindow, maxTokens, input, reasoning }));
    const { defaultProvider: provider, defaultModel: modelId } = settings.getGlobalSettings();
    return c.json({ models, defaultModel: provider && modelId ? { provider, modelId } : null });
  });
  app.put("/api/settings/models", async (c) => {
    const body = await jsonObject(c);
    const { provider, modelId } = body;
    if (Object.keys(body).length !== 2 || typeof provider !== "string" || typeof modelId !== "string") {
      throw new HTTPException(400, { message: "需要 provider 和 modelId" });
    }
    const { runtime, settings } = await modelSettings();
    if (!runtime.getModel(provider, modelId)) throw new HTTPException(400, { message: "未知模型" });
    settings.setDefaultModelAndProvider(provider, modelId);
    await settings.flush();
    if (settings.drainErrors().some(error => error.scope === "global")) {
      throw new HTTPException(500, { message: "写入全局模型设置失败" });
    }
    options.notify?.({customType:"rspi-settings",data:{section:"models"}});
    return c.json({ provider, modelId });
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
    return c.json({ name, enabled });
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
      return { ...current, permissions };
    });
    options.notify?.({customType:"rspi-settings",data:{section:"permissions"}});
    return c.json(permissions);
  });
  return app;
}

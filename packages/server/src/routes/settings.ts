import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { loadConfig, RspiConfigSchema } from "@rspi/core";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { jsonObject, updateJson } from "./json-store.js";

import type { WorkspaceChange } from "@rspi/protocol";
interface SettingsOptions {
  notify?: (change: WorkspaceChange) => void;
  agentDir: string;
  cliPath: string;
  cwd: string;
  shutdown?: AbortSignal;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function listMcp({ agentDir, cliPath, cwd, shutdown }: SettingsOptions, requestSignal: AbortSignal) {
  const signal = shutdown ? AbortSignal.any([shutdown, requestSignal]) : requestSignal;
  const stdout = await new Promise<string>((accept, reject) => {
    execFile(process.execPath, [resolve(cliPath), "mcp", "list", "--json"], {
      cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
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

  app.get("/api/settings/mcp", async (c) => c.json(await listMcp(options, c.req.raw.signal)));
  app.put("/api/settings/mcp", async (c) => {
    const body = await jsonObject(c);
    const { name, enabled } = body;
    if (Object.keys(body).length !== 2 || typeof name !== "string" || !name || typeof enabled !== "boolean") {
      throw new HTTPException(400, { message: "需要服务名称和 enabled 布尔值" });
    }
    await updateJson<Record<string, unknown>>(join(agentDir, "mcp.json"), {}, (current) => {
      const servers = current.mcpServers;
      if (!object(servers) || !Object.hasOwn(servers, name)) throw new HTTPException(404, { message: "未知的全局 MCP 服务" });
      const server = servers[name];
      if (!object(server)) throw new HTTPException(409, { message: "MCP 服务配置无效" });
      return { ...current, mcpServers: { ...servers, [name]: { ...server, enabled } } };
    });
    options.notify?.({customType:"rspi-settings",data:{section:"mcp"}});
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

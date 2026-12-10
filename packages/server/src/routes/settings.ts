import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadConfig, RspiConfigSchema, STATIC_TOOL_CATALOG, TiandituStyleSchema, type TiandituStyle, type ToolCatalogEntry } from "@rspi/core";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { ensureProjectDirectory, fileError } from "../files/paths.js";
import { agentRoutes } from "./agents.js";
import { createScopeHelper, existingProjectPath, isObject, jsonObject, mergeSecretMap, updateJson, updateRspiConfig, validateSafeId } from "./json-store.js";
import { deleteModelProvider, discoverRemoteModels, getModelSettingsPayload, invalidateModelCache, isThinkingLevel, saveModelProvider, type ProviderWriteInput } from "./model-providers.js";
import { loadMcpConfig, mcpProbeTrust, validateMcpServerConfig } from "./pi-mcp.js";
import { skillRoutes } from "./skills.js";

interface SettingsOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string; cliPath: string; cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
  shutdown?: AbortSignal; fetchImpl?: typeof fetch;
}

const mcpNs = (n: string) => n.replace(/-/g, "_"), MCP_REL = join(".pi", "mcp.json");
const validateMcpName = (n: unknown) => validateSafeId(n, "MCP 服务名称无效，仅支持字母、数字及 . _ -");
const unknownMcp = () => new HTTPException(404, { message: "未知的 MCP 服务" });
const mcpChanged = () => new HTTPException(409, { message: "MCP 配置范围已改变，请重试" });

async function buildMcpEntry(name: string, body: Record<string, unknown>, scope: "global" | "project", existing?: Record<string, unknown>) {
  if (body.transport !== "http" && body.transport !== "stdio") throw new HTTPException(400, { message: "连接类型必须为 http 或 stdio" });
  const entry: Record<string, unknown> = {};
  if (typeof body.enabled === "boolean") entry.enabled = body.enabled; else if (typeof existing?.enabled === "boolean") entry.enabled = existing.enabled;
  for (const k of ["description", "exposure"] as const) if (typeof body[k] === "string" && (body[k] as string).trim()) entry[k] = (body[k] as string).trim();
  if (body.timeout !== undefined && body.timeout !== null && body.timeout !== "") {
    if (typeof body.timeout !== "number" || !Number.isFinite(body.timeout) || body.timeout <= 0) throw new HTTPException(400, { message: "超时时间必须为正数（秒）" });
    entry.timeout = Math.round(body.timeout);
  }
  if (body.transport === "http") {
    if (typeof body.url !== "string" || !body.url.trim()) throw new HTTPException(400, { message: "远程 HTTP 连接必须提供服务地址" });
    entry.url = body.url.trim();
    const h = mergeSecretMap(isObject(existing?.headers) ? (existing.headers as Record<string, string>) : undefined, body.headers, "请求头");
    if (h) entry.headers = h;
  } else {
    if (typeof body.command !== "string" || !body.command.trim()) throw new HTTPException(400, { message: "本地命令连接必须提供启动命令" });
    entry.command = body.command.trim();
    if (body.args !== undefined) {
      if (!Array.isArray(body.args) || !body.args.every((a) => typeof a === "string")) throw new HTTPException(400, { message: "命令参数必须是字符串数组" });
      const args = body.args.map((a) => a.trim()).filter(Boolean); if (args.length) entry.args = args;
    }
    if (typeof body.cwd === "string" && body.cwd.trim()) entry.cwd = body.cwd.trim();
    const env = mergeSecretMap(isObject(existing?.env) ? (existing.env as Record<string, string>) : undefined, body.env, "环境变量");
    if (env) entry.env = env;
  }
  const validated = await validateMcpServerConfig(name, entry);
  if (typeof validated === "string") throw new HTTPException(400, { message: validated });
  if (scope === "project" && "url" in validated && validated.auth) throw new HTTPException(400, { message: "项目级 MCP 配置不支持绑定提供商认证" });
  return entry;
}

const canonicalMcpFile = async (p: string) => { const c = await realpath(p).catch(fileError); if (!(await stat(c).catch(fileError)).isFile()) throw new HTTPException(409, { message: "MCP 配置必须为普通文件" }); return c; };
type McpListResult = { servers: Array<{ name: string; enabled: boolean; state: string; tools: string[] }>; errorCount: number };
interface McpProbe { promise: Promise<McpListResult>; controller: AbortController; refs: number; settled: boolean }
const mcpProbes = new Map<string, McpProbe>();

function listMcp({ agentDir, cliPath, shutdown }: SettingsOptions, cwd: string, reqSignal: AbortSignal, trusted?: boolean): Promise<McpListResult> {
  if (shutdown?.aborted || reqSignal.aborted) return Promise.reject(new HTTPException(503, { message: "MCP 状态查询已结束" }));
  const key = `${agentDir}\0${cliPath}\0${cwd}\0${trusted ?? ""}`;
  let probe = mcpProbes.get(key);
  if (!probe || probe.controller.signal.aborted) {
    const controller = new AbortController(), trust = trusted === undefined ? undefined : mcpProbeTrust(cwd, trusted);
    const created: McpProbe = { controller, refs: 0, settled: false, promise: undefined! };
    created.promise = new Promise<McpListResult>((accept, reject) => {
      execFile(process.execPath, [...(trust?.args ?? []), resolve(cliPath), "mcp", "list", "--json"], { cwd, env: { ...process.env, ...trust?.env, PI_CODING_AGENT_DIR: agentDir }, signal: controller.signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (controller.signal.aborted) return reject(new HTTPException(503, { message: "MCP 状态查询已结束" }));
        if (err && err.code !== 1) return reject(new HTTPException(502, { message: "MCP 状态查询失败" }));
        try {
          const r = JSON.parse(stdout);
          if (!Array.isArray(r.servers) || !Array.isArray(r.errors)) throw new Error();
          accept({
            servers: r.servers.map((s: unknown) => {
              if (!isObject(s) || typeof s.name !== "string" || typeof s.enabled !== "boolean" || typeof s.state !== "string" || !Array.isArray(s.tools) || !s.tools.every((t) => typeof t === "string")) throw new Error();
              return { name: s.name, enabled: s.enabled, state: s.state, tools: s.tools };
            }), errorCount: r.errors.length,
          });
        } catch { reject(new HTTPException(502, { message: "MCP 状态响应无效" })); }
      });
    }).finally(() => {
      created.settled = true;
      if (mcpProbes.get(key) === created) mcpProbes.delete(key);
    });
    created.promise.catch(() => {});
    mcpProbes.set(key, created);
    probe = created;
  }
  const active = probe;
  active.refs++;
  return new Promise<McpListResult>((accept, reject) => {
    let done = false;
    const finish = (cb: () => void) => {
      if (done) return;
      done = true;
      reqSignal.removeEventListener("abort", onAbort);
      shutdown?.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () => finish(() => {
      active.refs--;
      if (!active.settled && (shutdown?.aborted || active.refs <= 0)) {
        if (mcpProbes.get(key) === active) mcpProbes.delete(key);
        active.controller.abort();
      }
      reject(new HTTPException(503, { message: "MCP 状态查询已结束" }));
    });
    if (shutdown?.aborted || reqSignal.aborted) return onAbort();
    reqSignal.addEventListener("abort", onAbort, { once: true });
    shutdown?.addEventListener("abort", onAbort, { once: true });
    active.promise.then(
      (res) => finish(() => { active.refs--; accept(res); }),
      (err) => finish(() => { active.refs--; reject(err); }),
    );
  });
}

export function settingsRoutes(options: SettingsOptions): Hono {
  const { agentDir, cwd } = options, globalMcp = join(agentDir, "mcp.json"), app = new Hono();
  const { resolveProject, ensureTrustUnchanged } = createScopeHelper(options, "MCP 配置范围已改变，请重试");
  const notify = (section: "models" | "mcp" | "permissions" | "map", pid?: string) => { options.notify?.({ customType: "rspi-settings", data: { section } }, pid); if (section === "models" || section === "mcp") options.onConfigChanged?.(section, pid); };
  const mcpProject = async (pid: string) => {
    const p = await resolveProject(pid), directory = p.trusted ? await existingProjectPath(p.rootPath, ".pi", true, "项目 MCP 配置") : undefined;
    return { ...p, directory, file: directory ? await existingProjectPath(p.rootPath, MCP_REL, false, "项目 MCP 配置") : undefined };
  };
  const mcpSelection = async (name: string, p: Awaited<ReturnType<typeof mcpProject>>) => {
    const e = (await loadMcpConfig({ agentDir, cwd: p.rootPath, projectTrusted: p.trusted })).servers.find((s) => s.name === name);
    if (!e) throw unknownMcp();
    const local = e.override !== undefined || e.scope === "project", canonical = local ? p.file : await canonicalMcpFile(globalMcp);
    if (!canonical || (e.override ?? e.source) !== (local ? join(p.rootPath, MCP_REL) : globalMcp)) throw mcpChanged();
    return { ...p, local, canonical, scope: e.scope };
  };
  const mutateMcp = async (name: string, pid: string | undefined, extErr: string | undefined, build: (sel?: Awaited<ReturnType<typeof mcpSelection>>) => Promise<Record<string, unknown>> | Record<string, unknown>) => {
    const sel = pid === undefined ? undefined : await mcpSelection(name, await mcpProject(pid));
    if (extErr && sel?.scope === "extension") throw new HTTPException(400, { message: extErr });
    const canonical = sel?.canonical ?? await canonicalMcpFile(globalMcp), nextEntry = await build(sel);
    await updateJson<Record<string, unknown>>(canonical, {}, (cur) => {
      const servers = isObject(cur) ? cur.mcpServers : undefined;
      if (!isObject(servers) || !Object.hasOwn(servers, name)) throw sel ? mcpChanged() : unknownMcp();
      if ("__delete" in nextEntry) { const copy = { ...servers }; delete copy[name]; return { ...cur, mcpServers: copy }; }
      if ("__toggle" in nextEntry) { if (!isObject(servers[name])) throw new HTTPException(409, { message: "MCP 服务配置无效" }); return { ...cur, mcpServers: { ...servers, [name]: { ...servers[name], enabled: nextEntry.__toggle } } }; }
      return { ...cur, mcpServers: { ...servers, [name]: nextEntry } };
    }, {
      validate: pid !== undefined && sel ? async () => {
        try {
          const p = await mcpProject(pid); if (p.rootPath !== sel.rootPath || p.trusted !== sel.trusted || p.directory !== sel.directory || p.file !== sel.file) throw mcpChanged();
          const cur = await mcpSelection(name, p); if (cur.local !== sel.local || cur.canonical !== sel.canonical || cur.scope !== sel.scope) throw mcpChanged();
        } catch (e) { if (e instanceof HTTPException && [403, 404, 409].includes(e.status)) throw mcpChanged(); throw e; }
      } : async () => { if (await canonicalMcpFile(globalMcp).catch(() => undefined) !== canonical) throw mcpChanged(); },
      beforeReplace: sel ? () => ensureTrustUnchanged(sel) : undefined,
    });
    notify("mcp", sel?.local ? pid : undefined); return sel?.local ? ("project" as const) : ("global" as const);
  };
  const readMap = () => {
    const { config } = loadConfig({ agentDir, workspace: cwd }), saved = config.map.tiandituToken?.trim() || undefined, env = process.env.RSPI_TIANDITU_TOKEN?.trim() || undefined;
    return { tiandituToken: saved ?? env ?? null, tiandituTokenSource: saved ? ("config" as const) : env ? ("env" as const) : ("none" as const), tiandituStyle: config.map.tiandituStyle };
  };

  app.get("/api/settings/models", async (c) => c.json(await getModelSettingsPayload(agentDir, cwd)));
  app.put("/api/settings/models", async (c) => {
    const b = await jsonObject(c), keys = Object.keys(b);
    if (!keys.length || keys.some((k) => !["provider", "modelId", "thinkingLevel"].includes(k))) throw new HTTPException(400, { message: "无效的模型设置参数" });
    const hasP = Object.hasOwn(b, "provider"), hasM = Object.hasOwn(b, "modelId"), hasT = Object.hasOwn(b, "thinkingLevel");
    if (hasP !== hasM || (hasP && (typeof b.provider !== "string" || !b.provider || typeof b.modelId !== "string" || !b.modelId))) throw new HTTPException(400, { message: "需要同时提供有效的 provider 和 modelId" });
    if (hasT && !isThinkingLevel(b.thinkingLevel)) throw new HTTPException(400, { message: "无效的思考强度级别" });
    if (hasP && !(await getModelSettingsPayload(agentDir, cwd)).models.some((m) => m.provider === b.provider && m.id === b.modelId)) throw new HTTPException(400, { message: "未知或未添加的模型" });
    await updateJson<Record<string, unknown>>(join(agentDir, "settings.json"), {}, (cur) => ({ ...(isObject(cur) ? cur : {}), ...(hasP ? { defaultProvider: b.provider, defaultModel: b.modelId } : {}), ...(hasT ? { defaultThinkingLevel: b.thinkingLevel } : {}) })).catch(() => { throw new HTTPException(500, { message: "写入全局模型设置失败" }); });
    invalidateModelCache(agentDir); options.notify?.({ customType: "rspi-settings", data: { section: "models" } });
    return c.json({ ...(hasP ? { provider: b.provider as string, modelId: b.modelId as string } : {}), ...(hasT ? { thinkingLevel: b.thinkingLevel } : {}) });
  });
  app.post("/api/settings/models/providers", async (c) => { const b = await jsonObject(c), r = await saveModelProvider(agentDir, cwd, "create", b.id, b as ProviderWriteInput); notify("models"); return c.json(r, 201); });
  app.put("/api/settings/models/providers/:id", async (c) => { const r = await saveModelProvider(agentDir, cwd, "update", c.req.param("id"), (await jsonObject(c)) as ProviderWriteInput); notify("models"); return c.json(r); });
  app.delete("/api/settings/models/providers/:id", async (c) => { const r = await deleteModelProvider(agentDir, cwd, c.req.param("id")); notify("models"); return c.json(r); });
  app.post("/api/settings/models/providers/discover", async (c) => c.json(await discoverRemoteModels(agentDir, await jsonObject(c), c.req.raw.signal, options.fetchImpl)));

  app.get("/api/settings/mcp/config", async (c) => {
    const pid = c.req.query("projectId"), p = pid !== undefined ? await mcpProject(pid) : undefined;
    if (p) ensureTrustUnchanged(p);
    return c.json({
      canWriteProject: Boolean(pid && p?.trusted),
      servers: (await loadMcpConfig({ agentDir, cwd: p?.rootPath ?? cwd, projectTrusted: p?.trusted ?? false })).servers.map((e) => {
        const cfg = e.config as unknown as Record<string, unknown>, isHttp = typeof cfg.url === "string";
        return {
          name: e.name, enabled: cfg.enabled !== false, scope: e.override !== undefined ? "project" : (e.scope ?? "global"), editable: e.scope !== "extension" && e.override === undefined,
          transport: isHttp ? ("http" as const) : ("stdio" as const), ...(isHttp ? { url: cfg.url as string } : {}), ...(!isHttp && typeof cfg.command === "string" ? { command: cfg.command } : {}),
          ...(!isHttp && Array.isArray(cfg.args) ? { args: cfg.args.filter((a): a is string => typeof a === "string") } : {}), ...(!isHttp && typeof cfg.cwd === "string" ? { cwd: cfg.cwd } : {}),
          ...(typeof cfg.description === "string" ? { description: cfg.description } : {}), ...(typeof cfg.exposure === "string" ? { exposure: cfg.exposure } : {}),
          ...(typeof cfg.timeout === "number" ? { timeout: cfg.timeout } : {}), headerKeys: isObject(cfg.headers) ? Object.keys(cfg.headers) : [], envKeys: isObject(cfg.env) ? Object.keys(cfg.env) : [],
        };
      }),
    });
  });
  app.get("/api/settings/mcp", async (c) => {
    const pid = c.req.query("projectId"), p = pid !== undefined ? await mcpProject(pid) : undefined;
    if (p) ensureTrustUnchanged(p);
    return c.json(await listMcp(options, p?.rootPath ?? cwd, c.req.raw.signal, p?.trusted));
  });
  app.put("/api/settings/mcp", async (c) => {
    const b = await jsonObject(c), { name, enabled, projectId } = b;
    if (Object.keys(b).some((k) => !["name", "enabled", "projectId"].includes(k)) || typeof name !== "string" || !name || typeof enabled !== "boolean" || (projectId !== undefined && (typeof projectId !== "string" || !projectId))) throw new HTTPException(400, { message: "需要服务名称和 enabled 布尔值" });
    await mutateMcp(name, projectId as string | undefined, undefined, () => ({ __toggle: enabled })); return c.json({ name, enabled });
  });
  app.post("/api/settings/mcp/servers", async (c) => {
    const b = await jsonObject(c), name = validateMcpName(b.name), scope = b.scope === "project" ? "project" : "global", pid = typeof b.projectId === "string" && b.projectId ? b.projectId : undefined;
    let targetPath: string, local = false, existing = false, project: Awaited<ReturnType<typeof mcpProject>> | undefined;
    if (scope === "global") { const ex = await canonicalMcpFile(globalMcp).catch((e: unknown) => (e instanceof HTTPException && e.status === 404 ? undefined : Promise.reject(e))); targetPath = ex ?? globalMcp; existing = Boolean(ex); }
    else {
      if (!pid) throw new HTTPException(400, { message: "项目级 MCP 配置需要指定项目" });
      project = await mcpProject(pid); ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再写入项目级 MCP 配置" });
      targetPath = project.file ?? join(await ensureProjectDirectory(project.rootPath, ".pi"), "mcp.json"); local = true; existing = Boolean(project.file);
    }
    const entry = await buildMcpEntry(name, b, scope);
    await updateJson<Record<string, unknown>>(targetPath, { autoEnableCodemode: false, mcpServers: {} }, (cur) => {
      if (!isObject(cur)) throw new HTTPException(409, { message: "MCP 配置必须是 JSON 对象" });
      const servers = isObject(cur.mcpServers) ? { ...cur.mcpServers } : {};
      if (Object.hasOwn(servers, name)) throw new HTTPException(409, { message: `MCP 服务「${name}」已存在` });
      const clash = Object.keys(servers).find((o) => mcpNs(o) === mcpNs(name));
      if (clash) throw new HTTPException(409, { message: `服务名称「${name}」与「${clash}」命名空间冲突` });
      return { ...cur, mcpServers: { ...servers, [name]: entry } };
    }, existing ? {
      validate: async () => {
        if (local && pid && project) { const r = await mcpProject(pid); ensureTrustUnchanged(r); if (!r.trusted || r.file !== targetPath) throw mcpChanged(); }
        else if (!local && await canonicalMcpFile(globalMcp).catch(() => undefined) !== targetPath) throw mcpChanged();
      },
      beforeReplace: project ? () => ensureTrustUnchanged(project!) : undefined,
    } : undefined);
    notify("mcp", local ? pid : undefined); return c.json({ name, scope }, 201);
  });
  app.put("/api/settings/mcp/servers/:name", async (c) => {
    const name = validateMcpName(c.req.param("name")), b = await jsonObject(c), pid = typeof b.projectId === "string" && b.projectId ? b.projectId : undefined;
    const scope = await mutateMcp(name, pid, "扩展内置注册的 MCP 服务无法在此编辑", async (sel) => {
      const m = (await loadMcpConfig({ agentDir, cwd: sel?.rootPath ?? cwd, projectTrusted: sel?.trusted ?? false })).servers.find((s) => s.name === name);
      return buildMcpEntry(name, b, sel?.local ? "project" : "global", m && isObject(m.config) ? (m.config as unknown as Record<string, unknown>) : undefined);
    });
    return c.json({ name, scope });
  });
  app.delete("/api/settings/mcp/servers/:name", async (c) => { await mutateMcp(validateMcpName(c.req.param("name")), c.req.query("projectId"), "扩展内置注册的 MCP 服务无法删除", () => ({ __delete: true })); return c.body(null, 204); });
  app.get("/api/settings/permissions", (c) => c.json(loadConfig({ agentDir, workspace: cwd }).config.permissions));
  app.put("/api/settings/permissions", async (c) => {
    const permissions = await jsonObject(c);
    if (!Value.Check(RspiConfigSchema.properties.permissions, permissions)) throw new HTTPException(400, { message: "审批规则配置无效" });
    await updateRspiConfig(agentDir, (cur) => ({ ...cur, permissions })); notify("permissions"); return c.json(permissions);
  });
  app.get("/api/settings/map", (c) => c.json(readMap()));
  app.put("/api/settings/map", async (c) => {
    const b = await jsonObject(c), keys = Object.keys(b);
    if (!keys.length || keys.some((k) => k !== "tiandituToken" && k !== "tiandituStyle")) throw new HTTPException(400, { message: "无效的地图设置参数" });
    const hasT = Object.hasOwn(b, "tiandituToken"), hasS = Object.hasOwn(b, "tiandituStyle");
    let nextToken: string | undefined;
    if (hasT && b.tiandituToken !== null) {
      if (typeof b.tiandituToken !== "string" || b.tiandituToken.trim().length > 256 || /[\s\u0000-\u001f\u007f]/.test(b.tiandituToken.trim())) throw new HTTPException(400, { message: "天地图 API Key 格式无效" });
      nextToken = b.tiandituToken.trim() || undefined;
    }
    if (hasS && !Value.Check(TiandituStyleSchema, b.tiandituStyle)) throw new HTTPException(400, { message: "无效的天地图样式" });
    await updateRspiConfig(agentDir, (cur) => {
      const ex = isObject(cur.map) ? cur.map : {}, token = hasT ? nextToken : (typeof ex.tiandituToken === "string" && ex.tiandituToken.trim() ? ex.tiandituToken.trim() : undefined);
      const style: TiandituStyle = (hasS ? (b.tiandituStyle as TiandituStyle) : undefined) ?? (Value.Check(TiandituStyleSchema, ex.tiandituStyle) ? ex.tiandituStyle : "img");
      const nextMap = { tiandituStyle: style, ...(token ? { tiandituToken: token } : {}) };
      if (!Value.Check(RspiConfigSchema.properties.map, nextMap)) throw new HTTPException(400, { message: "地图配置无效" });
      return { ...cur, map: nextMap };
    }, "地图设置");
    notify("map"); return c.json(readMap());
  });
  app.get("/api/settings/tools", async (c) => {
    const pid = c.req.query("projectId"), p = pid ? await mcpProject(pid) : undefined;
    if (p) ensureTrustUnchanged(p);
    const tools: ToolCatalogEntry[] = [...STATIC_TOOL_CATALOG], seen = new Set(tools.map((t) => t.id));
    for (const e of (await loadMcpConfig({ agentDir, cwd: p?.rootPath ?? cwd, projectTrusted: p?.trusted ?? false })).servers) {
      const id = `mcp__${mcpNs(e.name)}__*`; if (!seen.has(id)) { seen.add(id); tools.push({ id, label: `${e.name} 全部工具`, group: "mcp", server: e.name }); }
    }
    return c.json({ tools });
  });
  return app.route("/", agentRoutes(options)).route("/", skillRoutes(options));
}

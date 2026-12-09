import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_SUBAGENT_NAMES, isBuiltinSubagentName, loadConfig, normalizeSubagentTools,
  parseSubagentMarkdown, RspiConfigSchema, serializeSubagentMarkdown,
  SUBAGENT_MAX_TURNS_LIMIT, SUBAGENT_NAME_RE, type SubagentRoleDefinition,
} from "@rspi/core";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "../files/paths.js";
import { atomicWriteText, createScopeHelper, existingProjectPath, isObject, jsonObject, readText, removeFileLocked, updateRspiConfig } from "./json-store.js";

export interface AgentRoutesOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string; cliPath: string; cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
}
export interface SubagentRoleItem extends SubagentRoleDefinition {
  scope: "global" | "project"; builtin: boolean; customized: boolean; overriddenByProject: boolean; editable: boolean; deletable: boolean;
}

const MAX_PROMPT_BYTES = 100 * 1024;
const normPrompt = (v: string) => v.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
const builtinPath = (cliPath: string, ...seg: string[]) =>
  [cliPath ? join(dirname(resolve(cliPath)), ...seg) : "", resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "resources", ...seg)].filter(Boolean).find((p) => existsSync(p));
const normModelRef = (v: unknown, label: string) => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.trim().length > 256 || /[\r\n\u0000-\u001f\u007f]/.test(v.trim())) throw new HTTPException(400, { message: `${label}格式无效或包含非法字符` });
  return v.trim() || undefined;
};

function validateSubagent(name: string, body: Record<string, unknown>): SubagentRoleDefinition {
  if (!SUBAGENT_NAME_RE.test(name)) throw new HTTPException(400, { message: "子智能体名称无效，仅支持字母、数字及 _ -，且需以字母或数字开头" });
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (description.length > 500 || /[\r\n\u0000-\u001f\u007f]/.test(description)) throw new HTTPException(400, { message: "子智能体简介不能超过 500 字且不能包含换行符" });
  let tools: string[];
  try { tools = normalizeSubagentTools(body.tools); } catch (e) { throw new HTTPException(400, { message: e instanceof Error ? e.message : "角色工具配置无效" }); }
  const model = normModelRef(body.model, "子智能体模型"), maxTurns = body.maxTurns ?? 30;
  if (typeof maxTurns !== "number" || !Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > SUBAGENT_MAX_TURNS_LIMIT) throw new HTTPException(400, { message: `最大轮数必须为 1 到 ${SUBAGENT_MAX_TURNS_LIMIT} 之间的整数` });
  if (typeof body.prompt !== "string" || !body.prompt.trim() || Buffer.byteLength(body.prompt, "utf8") > MAX_PROMPT_BYTES) throw new HTTPException(400, { message: "子智能体系统提示词不能为空且不能过长" });
  return { name, description, tools, ...(model ? { model } : {}), maxTurns, prompt: body.prompt.replace(/\r\n/g, "\n").trim() };
}

export function agentRoutes(options: AgentRoutesOptions): Hono {
  const { agentDir, cliPath, cwd } = options, { resolveProject, ensureTrustUnchanged, trustGuard } = createScopeHelper(options);
  const app = new Hono(), globalPromptPath = join(agentDir, "SYSTEM.md"), globalAgentsDir = join(agentDir, "agents");
  const readDefaultPrompt = async () => { const p = builtinPath(cliPath, "SYSTEM.md"); return p ? (await readText(p).catch(fileError)) ?? "" : ""; };
  const readBuiltinRole = async (n: string) => { const p = isBuiltinSubagentName(n) ? builtinPath(cliPath, "agents", `${n}.md`) : undefined; return p ? readText(p).catch(fileError) : undefined; };
  const notify = (pid?: string) => { options.notify?.({ customType: "rspi-settings", data: { section: "agents" } }, pid); options.onConfigChanged?.("agents", pid); };
  const trustedProject = async (pid: string | undefined, action: string) => {
    if (!pid) throw new HTTPException(400, { message: `${action}需要指定项目` });
    const p = await resolveProject(pid); ensureTrustUnchanged(p);
    if (!p.trusted) throw new HTTPException(403, { message: `请先信任当前项目，再${action}` });
    return { pid, p };
  };

  async function readAgentSettings() {
    const { config } = loadConfig({ agentDir, workspace: cwd }), [defPrompt, savedPrompt] = await Promise.all([readDefaultPrompt(), readText(globalPromptPath).catch(fileError)]);
    return { roles: { vision: config.roles.vision ?? null }, subagent: { maxConcurrency: config.subagent.maxConcurrency }, language: config.language, memory: config.memory, systemPrompt: savedPrompt ?? defPrompt, systemPromptCustomized: savedPrompt !== undefined };
  }

  async function buildGlobalRole(name: string, projectNames: Set<string>): Promise<SubagentRoleItem | null> {
    const builtin = isBuiltinSubagentName(name);
    const [fileSrc, builtinSrc] = await Promise.all([readText(join(globalAgentsDir, `${name}.md`)).catch(fileError), builtin ? readBuiltinRole(name) : Promise.resolve(undefined)]);
    const active = fileSrc?.trim() ? fileSrc : builtinSrc;
    if (!active?.trim()) return null;
    try {
      const customized = builtin && fileSrc !== undefined && builtinSrc !== undefined && fileSrc.replace(/\r\n/g, "\n").trim() !== builtinSrc.replace(/\r\n/g, "\n").trim();
      return { ...parseSubagentMarkdown(active, name), scope: "global", builtin, customized, overriddenByProject: projectNames.has(name), editable: true, deletable: !builtin };
    } catch { return null; }
  }

  async function readProjectRoles(rootPath: string): Promise<SubagentRoleItem[]> {
    const piDir = await existingProjectPath(rootPath, ".pi", true, "项目子智能体配置");
    const agentsDir = piDir ? await existingProjectPath(rootPath, join(".pi", "agents"), true, "项目子智能体配置") : undefined;
    if (!agentsDir) return [];
    const items: SubagentRoleItem[] = [];
    for (const entry of (await readdir(agentsDir).catch(() => [])).sort((a, b) => a.localeCompare(b))) {
      const name = entry.endsWith(".md") ? entry.slice(0, -3) : "";
      if (!name || !SUBAGENT_NAME_RE.test(name)) continue;
      const canonical = await existingProjectPath(rootPath, join(".pi", "agents", entry), false, "项目子智能体配置");
      const src = canonical ? await readText(canonical).catch(fileError) : undefined;
      if (src?.trim()) try { items.push({ ...parseSubagentMarkdown(src, name), scope: "project", builtin: isBuiltinSubagentName(name), customized: true, overriddenByProject: false, editable: true, deletable: true }); } catch {}
    }
    return items;
  }

  app.get("/api/settings/agent", async (c) => c.json(await readAgentSettings()));
  app.put("/api/settings/agent", async (c) => {
    const body = await jsonObject(c), keys = Object.keys(body);
    if (!keys.length || keys.some((k) => !["roles", "subagent", "language", "memory", "systemPrompt"].includes(k))) throw new HTTPException(400, { message: "无效的智能体设置参数" });
    let hasVision = false, nextVision: string | undefined, nextMaxConc: number | undefined, nextLang: string | undefined, nextPrompt: string | undefined;
    if (Object.hasOwn(body, "roles")) {
      if (!isObject(body.roles) || Object.keys(body.roles).some((k) => k !== "vision")) throw new HTTPException(400, { message: "辅助模型配置格式无效" });
      if (Object.hasOwn(body.roles, "vision")) { hasVision = true; nextVision = normModelRef(body.roles.vision, "视觉核验模型"); }
    }
    if (Object.hasOwn(body, "subagent")) {
      if (!isObject(body.subagent) || !Object.keys(body.subagent).length || Object.keys(body.subagent).some((k) => k !== "maxConcurrency") || !Value.Check(RspiConfigSchema.properties.subagent.properties.maxConcurrency, body.subagent.maxConcurrency)) throw new HTTPException(400, { message: "子智能体最大并发数需为 1 到 4 之间的整数" });
      nextMaxConc = body.subagent.maxConcurrency;
    }
    if (Object.hasOwn(body, "memory") && !Value.Check(RspiConfigSchema.properties.memory, body.memory)) throw new HTTPException(400, { message: "记忆自动反思配置无效" });
    if (Object.hasOwn(body, "language")) { if (typeof body.language !== "string" || !body.language.trim() || body.language.trim().length > 64) throw new HTTPException(400, { message: "回复语言格式无效" }); nextLang = body.language.trim(); }
    if (Object.hasOwn(body, "systemPrompt")) { if (typeof body.systemPrompt !== "string" || Buffer.byteLength(body.systemPrompt, "utf8") > MAX_PROMPT_BYTES) throw new HTTPException(400, { message: "系统提示词格式无效或过长" }); nextPrompt = body.systemPrompt.replace(/\r\n?/g, "\n"); }
    if (hasVision || nextMaxConc !== undefined || Object.hasOwn(body, "memory") || nextLang !== undefined) {
      await updateRspiConfig(agentDir, (cur) => {
        const next: Record<string, unknown> = { ...cur };
        if (hasVision) { const r = isObject(cur.roles) ? { ...cur.roles } : {}; if (nextVision !== undefined) r.vision = nextVision; else delete r.vision; next.roles = r; }
        if (nextMaxConc !== undefined) next.subagent = { ...(isObject(cur.subagent) ? cur.subagent : {}), maxConcurrency: nextMaxConc };
        if (Object.hasOwn(body, "memory")) next.memory = body.memory;
        if (nextLang !== undefined) next.language = nextLang;
        return next;
      });
    }
    if (nextPrompt !== undefined) {
      const def = await readDefaultPrompt();
      if (!normPrompt(nextPrompt) || normPrompt(nextPrompt) === normPrompt(def)) await removeFileLocked(globalPromptPath);
      else await atomicWriteText(globalPromptPath, nextPrompt.endsWith("\n") ? nextPrompt : `${nextPrompt}\n`);
    }
    notify(); return c.json(await readAgentSettings());
  });
  app.post("/api/settings/agent/prompt/reset", async (c) => { await removeFileLocked(globalPromptPath); notify(); return c.json(await readAgentSettings()); });

  app.get("/api/settings/subagents", async (c) => {
    const pid = c.req.query("projectId"); let projectRoles: SubagentRoleItem[] = [], canWriteProject = false;
    if (pid) { const p = await resolveProject(pid); ensureTrustUnchanged(p); if (p.trusted) { canWriteProject = true; projectRoles = await readProjectRoles(p.rootPath); } }
    const pNames = new Set(projectRoles.map((r) => r.name)), gNames = new Set<string>(BUILTIN_SUBAGENT_NAMES);
    for (const e of await readdir(globalAgentsDir).catch(() => [])) if (e.endsWith(".md") && SUBAGENT_NAME_RE.test(e.slice(0, -3))) gNames.add(e.slice(0, -3));
    const globalRoles = (await Promise.all([...gNames].sort((a, b) => a.localeCompare(b)).map((n) => buildGlobalRole(n, pNames)))).filter((r): r is SubagentRoleItem => Boolean(r));
    return c.json({ roles: [...projectRoles, ...globalRoles], canWriteProject });
  });

  async function writeRole(mode: "create" | "update", name: string, body: Record<string, unknown>) {
    const scope = body.scope === "project" ? "project" : "global", role = validateSubagent(name, body), md = serializeSubagentMarkdown(role);
    if (scope === "project") {
      const { pid, p } = await trustedProject(typeof body.projectId === "string" && body.projectId ? body.projectId : undefined, "写入项目级子智能体");
      const rel = join(".pi", "agents", `${name}.md`), ex = await existingProjectPath(p.rootPath, rel, false, "项目子智能体配置");
      if (mode === "create" && ex) throw new HTTPException(409, { message: `项目子智能体「${name}」已存在` });
      if (mode === "update" && !ex) throw new HTTPException(404, { message: `找不到项目子智能体「${name}」` });
      const dir = mode === "create" ? await ensureProjectDirectory(p.rootPath, join(".pi", "agents")) : undefined;
      await atomicWriteText(ex ?? join(dir!, `${name}.md`), md, trustGuard(pid, p, async (ref) => {
        if (mode === "create") {
          if (await ensureProjectDirectory(ref.rootPath, join(".pi", "agents")) !== dir) throw new HTTPException(409, { message: "项目子智能体目录已改变，请重试" });
          if (await existingProjectPath(ref.rootPath, rel, false, "项目子智能体配置")) throw new HTTPException(409, { message: `项目子智能体「${name}」已存在` });
        } else if (await existingProjectPath(ref.rootPath, rel, false, "项目子智能体配置") !== ex) throw new HTTPException(409, { message: "子智能体配置已改变，请重试" });
      }));
      notify(pid); return { ...role, scope: "project" as const, builtin: isBuiltinSubagentName(name), customized: true, overriddenByProject: false, editable: true, deletable: true };
    }
    const target = join(globalAgentsDir, `${name}.md`);
    if (mode === "create" && (isBuiltinSubagentName(name) || existsSync(target))) throw new HTTPException(409, { message: `子智能体「${name}」已存在` });
    if (mode === "update" && !isBuiltinSubagentName(name) && !existsSync(target)) throw new HTTPException(404, { message: `找不到子智能体「${name}」` });
    await atomicWriteText(target, md, mode === "create" ? { validate: async () => { if (existsSync(target)) throw new HTTPException(409, { message: `子智能体「${name}」已存在` }); } } : undefined);
    notify(); return mode === "update" ? await buildGlobalRole(name, new Set()) : { ...role, scope: "global" as const, builtin: false, customized: false, overriddenByProject: false, editable: true, deletable: true };
  }

  app.post("/api/settings/subagents", async (c) => { const b = await jsonObject(c); return c.json(await writeRole("create", typeof b.name === "string" ? b.name.trim() : "", b), 201); });
  app.put("/api/settings/subagents/:name", async (c) => c.json(await writeRole("update", c.req.param("name"), await jsonObject(c))));
  app.delete("/api/settings/subagents/:name", async (c) => {
    const name = c.req.param("name"), scope = c.req.query("scope") === "project" ? "project" : "global";
    if (!SUBAGENT_NAME_RE.test(name)) throw new HTTPException(400, { message: "无效的子智能体名称" });
    if (scope === "project") {
      const { pid, p } = await trustedProject(c.req.query("projectId") || undefined, "删除项目级子智能体");
      const canonical = await existingProjectPath(p.rootPath, join(".pi", "agents", `${name}.md`), false, "项目子智能体配置");
      if (!canonical) throw new HTTPException(404, { message: `找不到项目子智能体「${name}」` });
      const info = await lstat(canonical).catch(fileError);
      if (info.isSymbolicLink() || !info.isFile()) throw new HTTPException(403, { message: "项目子智能体文件路径无效" });
      await removeFileLocked(canonical, { guard: () => ensureTrustUnchanged(p) }); notify(pid); return c.body(null, 204);
    }
    if (isBuiltinSubagentName(name)) throw new HTTPException(400, { message: "默认子智能体不支持删除，可使用恢复默认" });
    const target = join(globalAgentsDir, `${name}.md`);
    const canonical = await resolveAllowedFile(globalAgentsDir, `${name}.md`).catch((e: unknown) => { if (e instanceof HTTPException && e.status === 404) throw new HTTPException(404, { message: `找不到子智能体「${name}」` }); throw e; });
    if ((await lstat(target).catch(fileError)).isSymbolicLink() || canonical !== (await realpath(target).catch(fileError))) throw new HTTPException(403, { message: "子智能体文件路径无效" });
    await removeFileLocked(canonical); notify(); return c.body(null, 204);
  });
  app.post("/api/settings/subagents/:name/reset", async (c) => {
    const name = c.req.param("name");
    if (!isBuiltinSubagentName(name)) throw new HTTPException(400, { message: "仅内置默认子智能体支持恢复默认" });
    const src = await readBuiltinRole(name);
    if (!src?.trim()) throw new HTTPException(404, { message: `未找到内置角色模板「${name}」` });
    await atomicWriteText(join(globalAgentsDir, `${name}.md`), src.endsWith("\n") ? src : `${src}\n`);
    notify(); return c.json(await buildGlobalRole(name, new Set()));
  });
  return app;
}

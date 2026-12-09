import { randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_SUBAGENT_NAMES,
  isBuiltinSubagentName,
  isValidGlobalConfig,
  loadConfig,
  normalizeSubagentTools,
  parseSubagentMarkdown,
  RspiConfigSchema,
  serializeSubagentMarkdown,
  SUBAGENT_MAX_TURNS_LIMIT,
  SUBAGENT_NAME_RE,
  type SubagentRoleDefinition,
} from "@rspi/core";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Value } from "typebox/value";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "../files/paths.js";
import { jsonObject, updateJson } from "./json-store.js";

export interface AgentRoutesOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string;
  cliPath: string;
  cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
}

export interface SubagentRoleItem extends SubagentRoleDefinition {
  scope: "global" | "project";
  builtin: boolean;
  customized: boolean;
  overriddenByProject: boolean;
  editable: boolean;
  deletable: boolean;
}

const MAX_PROMPT_BYTES = 100 * 1024;
const MAX_DESCRIPTION_CHARS = 500;
const fileWriteQueue = new Map<string, Promise<unknown>>();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveBuiltinResource(cliPath: string, ...segments: string[]): string | undefined {
  const candidates = [
    cliPath ? join(dirname(resolve(cliPath)), ...segments) : "",
    resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "resources", ...segments),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "EISDIR") {
      throw new HTTPException(409, { message: "配置文件路径是目录而非普通文件" });
    }
    fileError(error);
  }
}

function normalizePromptForCompare(value: string): string {
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

async function enqueueFileOp<T>(targetPath: string, run: () => Promise<T>): Promise<T> {
  const previous = fileWriteQueue.get(targetPath);
  const pending = previous ? previous.then(run, run) : run();
  fileWriteQueue.set(targetPath, pending);
  try {
    return await pending;
  } finally {
    if (fileWriteQueue.get(targetPath) === pending) fileWriteQueue.delete(targetPath);
  }
}

async function writeTextSerialized(
  targetPath: string,
  content: string,
  guard?: { validate?: () => Promise<void>; beforeReplace?: () => void },
): Promise<void> {
  await enqueueFileOp(targetPath, async () => {
    await guard?.validate?.();
    await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      await guard?.validate?.();
      if (guard?.beforeReplace) {
        guard.beforeReplace();
        renameSync(tmp, targetPath);
      } else {
        await rename(tmp, targetPath);
      }
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  });
}

async function removeFileSerialized(targetPath: string): Promise<void> {
  await enqueueFileOp(targetPath, async () => {
    try {
      await unlink(targetPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code === "EISDIR") {
        throw new HTTPException(409, { message: "配置文件路径是目录而非普通文件" });
      }
      fileError(error);
    }
  });
}

async function existingProjectPath(rootPath: string, relPath: string, directory: boolean): Promise<string | undefined> {
  const canonical = await resolveAllowedFile(rootPath, relPath).catch((error: unknown) => {
    if (error instanceof HTTPException && error.status === 404) return undefined;
    throw error;
  });
  if (!canonical) {
    const unresolved = await lstat(join(rootPath, relPath)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") fileError(error);
      return undefined;
    });
    if (unresolved) throw new HTTPException(403, { message: "项目子智能体配置路径无法验证" });
    return undefined;
  }
  const info = await stat(canonical).catch(fileError);
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new HTTPException(409, { message: "项目子智能体配置路径类型无效" });
  }
  return canonical;
}

function normalizeOptionalModelRef(value: unknown, fieldLabel: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new HTTPException(400, { message: `${fieldLabel}格式无效` });
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 256 || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HTTPException(400, { message: `${fieldLabel}包含非法字符` });
  }
  return trimmed;
}

function validateSubagentInput(name: string, body: Record<string, unknown>): SubagentRoleDefinition {
  if (!SUBAGENT_NAME_RE.test(name)) {
    throw new HTTPException(400, { message: "子智能体名称无效，仅支持字母、数字及 _ -，且需以字母或数字开头" });
  }
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new HTTPException(400, { message: `子智能体简介不能超过 ${MAX_DESCRIPTION_CHARS} 字` });
  }
  if (/[\r\n\u0000-\u001f\u007f]/.test(description)) {
    throw new HTTPException(400, { message: "子智能体简介不能包含换行符" });
  }
  let tools: string[];
  try {
    tools = normalizeSubagentTools(body.tools);
  } catch (error) {
    throw new HTTPException(400, { message: error instanceof Error ? error.message : "角色工具配置无效" });
  }
  const model = normalizeOptionalModelRef(body.model, "子智能体模型");
  const maxTurnsRaw = body.maxTurns === undefined || body.maxTurns === null ? 30 : body.maxTurns;
  if (
    typeof maxTurnsRaw !== "number" ||
    !Number.isSafeInteger(maxTurnsRaw) ||
    maxTurnsRaw < 1 ||
    maxTurnsRaw > SUBAGENT_MAX_TURNS_LIMIT
  ) {
    throw new HTTPException(400, { message: `最大轮数必须为 1 到 ${SUBAGENT_MAX_TURNS_LIMIT} 之间的整数` });
  }
  if (typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw new HTTPException(400, { message: "子智能体系统提示词不能为空" });
  }
  if (Buffer.byteLength(body.prompt, "utf8") > MAX_PROMPT_BYTES) {
    throw new HTTPException(400, { message: "子智能体系统提示词内容过长" });
  }
  return {
    name,
    description,
    tools,
    ...(model ? { model } : {}),
    maxTurns: maxTurnsRaw,
    prompt: body.prompt.replace(/\r\n/g, "\n").trim(),
  };
}

export function agentRoutes(options: AgentRoutesOptions): Hono {
  const { agentDir, cliPath, cwd } = options;
  const app = new Hono();
  const globalSystemPromptPath = join(agentDir, "SYSTEM.md");
  const globalAgentsDir = join(agentDir, "agents");

  async function resolveProject(projectId: string) {
    if (!options.resolveProject) throw new HTTPException(404, { message: "项目不存在" });
    const project = await options.resolveProject(projectId);
    const rootPath = await realpath(project.rootPath).catch(fileError);
    if (rootPath !== project.rootPath) {
      throw new HTTPException(403, { message: "项目根目录已改变" });
    }
    const trusted = project.trusted === true;
    return { rootPath, trusted };
  }

  function ensureTrustUnchanged(project: { rootPath: string; trusted: boolean }) {
    if (options.projectTrusted && options.projectTrusted(project.rootPath) !== project.trusted) {
      throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
    }
  }

  async function readDefaultSystemPrompt(): Promise<string> {
    const templatePath = resolveBuiltinResource(cliPath, "SYSTEM.md");
    if (!templatePath) return "";
    return (await readTextIfExists(templatePath)) ?? "";
  }

  async function readBuiltinRoleSource(name: string): Promise<string | undefined> {
    if (!isBuiltinSubagentName(name)) return undefined;
    const templatePath = resolveBuiltinResource(cliPath, "agents", `${name}.md`);
    if (!templatePath) return undefined;
    return readTextIfExists(templatePath);
  }

  async function readAgentSettingsPayload() {
    const { config } = loadConfig({ agentDir, workspace: cwd });
    const defaultPrompt = await readDefaultSystemPrompt();
    const savedPrompt = await readTextIfExists(globalSystemPromptPath);
    return {
      roles: {
        vision: config.roles.vision ?? null,
      },
      subagent: {
        maxConcurrency: config.subagent.maxConcurrency,
      },
      language: config.language,
      memory: config.memory,
      systemPrompt: savedPrompt ?? defaultPrompt,
      systemPromptCustomized: savedPrompt !== undefined,
    };
  }

  async function buildGlobalRoleItem(name: string, projectNames: Set<string>): Promise<SubagentRoleItem | null> {
    const builtin = isBuiltinSubagentName(name);
    const filePath = join(globalAgentsDir, `${name}.md`);
    const fileSource = await readTextIfExists(filePath);
    const builtinSource = builtin ? await readBuiltinRoleSource(name) : undefined;
    const activeSource = fileSource?.trim() ? fileSource : builtinSource;
    if (!activeSource?.trim()) return null;
    try {
      const parsed = parseSubagentMarkdown(activeSource, name);
      const customized =
        builtin &&
        fileSource !== undefined &&
        builtinSource !== undefined &&
        fileSource.replace(/\r\n/g, "\n").trim() !== builtinSource.replace(/\r\n/g, "\n").trim();
      return {
        ...parsed,
        scope: "global",
        builtin,
        customized,
        overriddenByProject: projectNames.has(name),
        editable: true,
        deletable: !builtin,
      };
    } catch {
      return null;
    }
  }

  async function readProjectRoles(rootPath: string): Promise<SubagentRoleItem[]> {
    const piDir = await existingProjectPath(rootPath, ".pi", true);
    if (!piDir) return [];
    const agentsDir = await existingProjectPath(rootPath, join(".pi", "agents"), true);
    if (!agentsDir) return [];
    const entries = await readdir(agentsDir).catch(() => []);
    const items: SubagentRoleItem[] = [];
    for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
      if (!entry.endsWith(".md")) continue;
      const name = entry.slice(0, -3);
      if (!SUBAGENT_NAME_RE.test(name)) continue;
      const canonical = await existingProjectPath(rootPath, join(".pi", "agents", entry), false);
      if (!canonical) continue;
      const source = await readTextIfExists(canonical);
      if (!source?.trim()) continue;
      try {
        const parsed = parseSubagentMarkdown(source, name);
        items.push({
          ...parsed,
          scope: "project",
          builtin: isBuiltinSubagentName(name),
          customized: true,
          overriddenByProject: false,
          editable: true,
          deletable: true,
        });
      } catch {
        // Ignore malformed role markdown during listing so other valid roles stay manageable.
      }
    }
    return items;
  }

  app.get("/api/settings/agent", async (c) => {
    return c.json(await readAgentSettingsPayload());
  });

  app.put("/api/settings/agent", async (c) => {
    const body = await jsonObject(c);
    const allowedKeys = new Set([
      "roles",
      "subagent",
      "language",
      "memory",
      "systemPrompt",
    ]);
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((key) => !allowedKeys.has(key))) {
      throw new HTTPException(400, { message: "无效的智能体设置参数" });
    }

    let hasVisionPatch = false;
    let nextVision: string | undefined;
    if (Object.hasOwn(body, "roles")) {
      if (!isObject(body.roles)) throw new HTTPException(400, { message: "辅助模型配置格式无效" });
      const roleKeys = new Set(["vision"]);
      if (Object.keys(body.roles).some((key) => !roleKeys.has(key))) {
        throw new HTTPException(400, { message: "包含不支持配置的模型角色" });
      }
      if (Object.hasOwn(body.roles, "vision")) {
        hasVisionPatch = true;
        nextVision = normalizeOptionalModelRef(body.roles.vision, "视觉核验模型");
      }
    }

    let nextMaxConcurrency: number | undefined;
    if (Object.hasOwn(body, "subagent")) {
      if (!isObject(body.subagent)) {
        throw new HTTPException(400, { message: "子智能体并发配置格式无效" });
      }
      const subagentKeys = Object.keys(body.subagent);
      if (subagentKeys.length === 0 || subagentKeys.some((key) => key !== "maxConcurrency")) {
        throw new HTTPException(400, { message: "子智能体调度参数无效" });
      }
      if (!Value.Check(RspiConfigSchema.properties.subagent.properties.maxConcurrency, body.subagent.maxConcurrency)) {
        throw new HTTPException(400, { message: "子智能体最大并发数需为 1 到 4 之间的整数" });
      }
      nextMaxConcurrency = body.subagent.maxConcurrency;
    }

    if (Object.hasOwn(body, "memory") && !Value.Check(RspiConfigSchema.properties.memory, body.memory)) {
      throw new HTTPException(400, { message: "记忆自动反思配置无效" });
    }
    let nextLanguage: string | undefined;
    if (Object.hasOwn(body, "language")) {
      if (typeof body.language !== "string" || !body.language.trim() || body.language.trim().length > 64) {
        throw new HTTPException(400, { message: "回复语言格式无效" });
      }
      nextLanguage = body.language.trim();
    }
    let nextPrompt: string | undefined;
    if (Object.hasOwn(body, "systemPrompt")) {
      if (typeof body.systemPrompt !== "string") {
        throw new HTTPException(400, { message: "系统提示词格式无效" });
      }
      if (Buffer.byteLength(body.systemPrompt, "utf8") > MAX_PROMPT_BYTES) {
        throw new HTTPException(400, { message: "系统提示词内容过长" });
      }
      nextPrompt = body.systemPrompt.replace(/\r\n?/g, "\n");
    }

    const hasJsonPatch =
      hasVisionPatch ||
      nextMaxConcurrency !== undefined ||
      Object.hasOwn(body, "memory") ||
      nextLanguage !== undefined;

    if (hasJsonPatch) {
      await updateJson<Record<string, unknown>>(join(agentDir, "rspi.json"), {}, (current) => {
        if (!isObject(current)) throw new HTTPException(409, { message: "全局配置必须是 JSON 对象" });
        const next: Record<string, unknown> = { ...current };
        if (hasVisionPatch) {
          const existingRoles = isObject(current.roles) ? { ...current.roles } : {};
          if (nextVision !== undefined) existingRoles.vision = nextVision;
          else delete existingRoles.vision;
          next.roles = existingRoles;
        }
        if (nextMaxConcurrency !== undefined) {
          const existingSubagent = isObject(current.subagent) ? { ...current.subagent } : {};
          next.subagent = { ...existingSubagent, maxConcurrency: nextMaxConcurrency };
        }
        if (Object.hasOwn(body, "memory")) next.memory = body.memory;
        if (nextLanguage !== undefined) next.language = nextLanguage;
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
    }

    if (nextPrompt !== undefined) {
      const defaultPrompt = await readDefaultSystemPrompt();
      const normalizedCompare = normalizePromptForCompare(nextPrompt);
      if (!normalizedCompare || normalizedCompare === normalizePromptForCompare(defaultPrompt)) {
        await removeFileSerialized(globalSystemPromptPath);
      } else {
        const normalized = nextPrompt.endsWith("\n") ? nextPrompt : `${nextPrompt}\n`;
        await writeTextSerialized(globalSystemPromptPath, normalized);
      }
    }

    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    return c.json(await readAgentSettingsPayload());
  });

  app.post("/api/settings/agent/prompt/reset", async (c) => {
    await removeFileSerialized(globalSystemPromptPath);
    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    return c.json(await readAgentSettingsPayload());
  });

  app.get("/api/settings/subagents", async (c) => {
    const projectId = c.req.query("projectId");
    let projectRoles: SubagentRoleItem[] = [];
    let canWriteProject = false;
    if (projectId !== undefined && projectId !== "") {
      const project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
      if (project.trusted) {
        canWriteProject = true;
        projectRoles = await readProjectRoles(project.rootPath);
      }
    }

    const projectNames = new Set(projectRoles.map((role) => role.name));
    const globalNames = new Set<string>(BUILTIN_SUBAGENT_NAMES);
    const dirEntries = await readdir(globalAgentsDir).catch(() => []);
    for (const entry of dirEntries) {
      if (!entry.endsWith(".md")) continue;
      const name = entry.slice(0, -3);
      if (SUBAGENT_NAME_RE.test(name)) globalNames.add(name);
    }

    const globalRoles: SubagentRoleItem[] = [];
    for (const name of Array.from(globalNames).sort((a, b) => a.localeCompare(b))) {
      const item = await buildGlobalRoleItem(name, projectNames);
      if (item) globalRoles.push(item);
    }

    return c.json({
      roles: [...projectRoles, ...globalRoles],
      canWriteProject,
    });
  });

  app.post("/api/settings/subagents", async (c) => {
    const body = await jsonObject(c);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const scope = body.scope === "project" ? "project" : "global";
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const role = validateSubagentInput(name, body);
    const markdown = serializeSubagentMarkdown(role);

    if (scope === "project") {
      if (!projectId) throw new HTTPException(400, { message: "项目级子智能体需要指定项目" });
      const project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再写入项目级子智能体" });
      const agentsDir = await ensureProjectDirectory(project.rootPath, join(".pi", "agents"));
      const existing = await existingProjectPath(project.rootPath, join(".pi", "agents", `${name}.md`), false);
      if (existing) throw new HTTPException(409, { message: `项目子智能体「${name}」已存在` });
      const targetPath = join(agentsDir, `${name}.md`);
      await writeTextSerialized(targetPath, markdown, {
        validate: async () => {
          const refreshed = await resolveProject(projectId);
          ensureTrustUnchanged(refreshed);
          if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
          const currentDir = await ensureProjectDirectory(refreshed.rootPath, join(".pi", "agents"));
          if (currentDir !== agentsDir) throw new HTTPException(409, { message: "项目子智能体目录已改变，请重试" });
          const checkExisting = await existingProjectPath(refreshed.rootPath, join(".pi", "agents", `${name}.md`), false);
          if (checkExisting) throw new HTTPException(409, { message: `项目子智能体「${name}」已存在` });
        },
        beforeReplace: () => ensureTrustUnchanged(project),
      });
      options.notify?.({ customType: "rspi-settings", data: { section: "agents" } }, projectId);
      options.onConfigChanged?.("agents", projectId);
      return c.json(
        {
          ...role,
          scope: "project",
          builtin: isBuiltinSubagentName(name),
          customized: true,
          overriddenByProject: false,
          editable: true,
          deletable: true,
        } satisfies SubagentRoleItem,
        201,
      );
    }

    const targetPath = join(globalAgentsDir, `${name}.md`);
    if (isBuiltinSubagentName(name) || existsSync(targetPath)) {
      throw new HTTPException(409, { message: `子智能体「${name}」已存在` });
    }
    await writeTextSerialized(targetPath, markdown, {
      validate: async () => {
        if (existsSync(targetPath)) throw new HTTPException(409, { message: `子智能体「${name}」已存在` });
      },
    });
    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    return c.json(
      {
        ...role,
        scope: "global",
        builtin: false,
        customized: false,
        overriddenByProject: false,
        editable: true,
        deletable: true,
      } satisfies SubagentRoleItem,
      201,
    );
  });

  app.put("/api/settings/subagents/:name", async (c) => {
    const name = c.req.param("name");
    const body = await jsonObject(c);
    const scope = body.scope === "project" ? "project" : "global";
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const role = validateSubagentInput(name, body);
    const markdown = serializeSubagentMarkdown(role);

    if (scope === "project") {
      if (!projectId) throw new HTTPException(400, { message: "项目级子智能体需要指定项目" });
      const project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再写入项目级子智能体" });
      const existing = await existingProjectPath(project.rootPath, join(".pi", "agents", `${name}.md`), false);
      if (!existing) throw new HTTPException(404, { message: `找不到项目子智能体「${name}」` });
      await writeTextSerialized(existing, markdown, {
        validate: async () => {
          const refreshed = await resolveProject(projectId);
          ensureTrustUnchanged(refreshed);
          if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
          const current = await existingProjectPath(refreshed.rootPath, join(".pi", "agents", `${name}.md`), false);
          if (current !== existing) throw new HTTPException(409, { message: "子智能体配置已改变，请重试" });
        },
        beforeReplace: () => ensureTrustUnchanged(project),
      });
      options.notify?.({ customType: "rspi-settings", data: { section: "agents" } }, projectId);
      options.onConfigChanged?.("agents", projectId);
      return c.json({
        ...role,
        scope: "project",
        builtin: isBuiltinSubagentName(name),
        customized: true,
        overriddenByProject: false,
        editable: true,
        deletable: true,
      } satisfies SubagentRoleItem);
    }

    const targetPath = join(globalAgentsDir, `${name}.md`);
    if (!isBuiltinSubagentName(name) && !existsSync(targetPath)) {
      throw new HTTPException(404, { message: `找不到子智能体「${name}」` });
    }
    await writeTextSerialized(targetPath, markdown);
    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    const updated = await buildGlobalRoleItem(name, new Set());
    return c.json(updated);
  });

  app.delete("/api/settings/subagents/:name", async (c) => {
    const name = c.req.param("name");
    if (!SUBAGENT_NAME_RE.test(name)) {
      throw new HTTPException(400, { message: "无效的子智能体名称" });
    }
    const scope = c.req.query("scope") === "project" ? "project" : "global";
    const projectId = c.req.query("projectId") || undefined;

    if (scope === "project") {
      if (!projectId) throw new HTTPException(400, { message: "删除项目级子智能体需要指定项目" });
      const project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再删除项目级子智能体" });
      const canonical = await existingProjectPath(project.rootPath, join(".pi", "agents", `${name}.md`), false);
      if (!canonical) throw new HTTPException(404, { message: `找不到项目子智能体「${name}」` });
      const info = await lstat(canonical).catch(fileError);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new HTTPException(403, { message: "项目子智能体文件路径无效" });
      }
      ensureTrustUnchanged(project);
      await unlink(canonical).catch(fileError);
      options.notify?.({ customType: "rspi-settings", data: { section: "agents" } }, projectId);
      options.onConfigChanged?.("agents", projectId);
      return c.body(null, 204);
    }

    if (isBuiltinSubagentName(name)) {
      throw new HTTPException(400, { message: "默认子智能体不支持删除，可使用恢复默认" });
    }
    const targetPath = join(globalAgentsDir, `${name}.md`);
    const canonical = await resolveAllowedFile(globalAgentsDir, `${name}.md`).catch((error: unknown) => {
      if (error instanceof HTTPException && error.status === 404) {
        throw new HTTPException(404, { message: `找不到子智能体「${name}」` });
      }
      throw error;
    });
    const info = await lstat(targetPath).catch(fileError);
    if (info.isSymbolicLink() || canonical !== (await realpath(targetPath).catch(fileError))) {
      throw new HTTPException(403, { message: "子智能体文件路径无效" });
    }
    await unlink(canonical).catch(fileError);
    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    return c.body(null, 204);
  });

  app.post("/api/settings/subagents/:name/reset", async (c) => {
    const name = c.req.param("name");
    if (!isBuiltinSubagentName(name)) {
      throw new HTTPException(400, { message: "仅内置默认子智能体支持恢复默认" });
    }
    const builtinSource = await readBuiltinRoleSource(name);
    if (!builtinSource?.trim()) {
      throw new HTTPException(404, { message: `未找到内置角色模板「${name}」` });
    }
    const targetPath = join(globalAgentsDir, `${name}.md`);
    await writeTextSerialized(targetPath, builtinSource.endsWith("\n") ? builtinSource : `${builtinSource}\n`);
    options.notify?.({ customType: "rspi-settings", data: { section: "agents" } });
    options.onConfigChanged?.("agents");
    const item = await buildGlobalRoleItem(name, new Set());
    return c.json(item);
  });

  return app;
}

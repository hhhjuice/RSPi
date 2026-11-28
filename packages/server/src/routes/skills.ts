import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DefaultPackageManager, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { WorkspaceChange } from "@rspi/protocol";
import busboy from "busboy";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "../files/paths.js";
import { jsonObject, updateJson } from "./json-store.js";

export interface SkillRoutesOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string;
  cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
}

export type SkillScope = "global" | "project";
export type SkillOrigin = "managed" | "agents" | "package";

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  origin: SkillOrigin;
  enabled: boolean;
  disableModelInvocation: boolean;
  editable: boolean;
  deletable: boolean;
  toggleable: boolean;
  fileCount: number;
  shadowedByProject: boolean;
}

export interface SkillDetail extends SkillItem {
  content: string;
}

interface DiscoveredSkill {
  item: SkillItem;
  filePath: string;
  baseDir: string;
  isSkillDir: boolean;
  skillRoot: string;
}

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_IMPORT_FILES = 100;
const MAX_IMPORT_TOTAL_BYTES = 10 * 1024 * 1024;
const IGNORED_IMPORT_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const skillWriteQueue = new Map<string, Promise<unknown>>();

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function normalizeExactPattern(pattern: string): string {
  const stripped = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
  return toPosixPath(stripped).replace(/\/+$/, "");
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateSkillName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HTTPException(400, { message: "技能名称必须是字符串" });
  }
  const name = raw.trim();
  if (!name || name.length > MAX_SKILL_NAME_LENGTH || !SKILL_NAME_RE.test(name)) {
    throw new HTTPException(400, {
      message: "技能名称仅支持小写字母、数字与单个连字符（不超过 64 字符）",
    });
  }
  return name;
}

function validateSkillDescription(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HTTPException(400, { message: "技能描述不能为空" });
  }
  const description = raw.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new HTTPException(400, { message: `技能描述不能超过 ${MAX_DESCRIPTION_LENGTH} 字符` });
  }
  return description;
}

function validateSkillContent(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HTTPException(400, { message: "技能指令正文必须是字符串" });
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CONTENT_BYTES) {
    throw new HTTPException(400, { message: "技能指令正文内容过长" });
  }
  return raw.replace(/\r\n/g, "\n");
}

function slugifySkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_SKILL_NAME_LENGTH)
    .replace(/-+$/g, "");
}

function extractFallbackDescription(body: string, fallbackName: string): string {
  const line = body
    .split(/\r?\n/)
    .map((entry) => entry.replace(/^#+\s*/, "").trim())
    .find((entry) => entry.length > 0);
  if (!line) return fallbackName;
  return line.length > 200 ? line.slice(0, 200).trim() : line;
}

const SAFE_UNQUOTED_YAML_RE = /^[a-zA-Z0-9._/@* -]+$/;
const YAML_KEYWORDS = new Set(["true", "false", "null", "~", "yes", "no", "on", "off"]);

function serializeYamlValue(value: unknown, indent = 0): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (
      normalized.length > 0 &&
      normalized === normalized.trim() &&
      !normalized.includes("\n") &&
      !YAML_KEYWORDS.has(normalized.toLowerCase()) &&
      SAFE_UNQUOTED_YAML_RE.test(normalized) &&
      !/^[-?:,[\]{}#&*!|>'"%@`]/.test(normalized)
    ) {
      return normalized;
    }
    return JSON.stringify(normalized);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((item) => typeof item !== "object" || item === null)) {
      return `[${value.map((item) => serializeYamlValue(item)).join(", ")}]`;
    }
    const pad = " ".repeat(indent + 2);
    return `\n${value.map((item) => `${pad}- ${serializeYamlValue(item, indent + 2)}`).join("\n")}`;
  }
  if (isObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const pad = " ".repeat(indent + 2);
    return `\n${entries.map(([k, v]) => `${pad}${k}: ${serializeYamlValue(v, indent + 2)}`).join("\n")}`;
  }
  return JSON.stringify(String(value));
}

function serializeSkillMarkdown(input: {
  name: string;
  description: string;
  disableModelInvocation?: boolean;
  content: string;
  extraFrontmatter?: Record<string, unknown>;
}): string {
  const lines = ["---", `name: ${input.name}`, `description: ${serializeYamlValue(input.description)}`];
  if (input.disableModelInvocation) {
    lines.push("disable-model-invocation: true");
  }
  if (input.extraFrontmatter) {
    for (const [key, value] of Object.entries(input.extraFrontmatter)) {
      if (key === "name" || key === "description" || key === "disable-model-invocation") continue;
      if (value === undefined) continue;
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) continue;
      lines.push(`${key}: ${serializeYamlValue(value)}`);
    }
  }
  const body = input.content.replace(/\r\n/g, "\n").trim();
  lines.push("---");
  if (body) lines.push(body);
  lines.push("");
  return lines.join("\n");
}

async function countSkillFiles(dir: string, limit = 500): Promise<number> {
  let count = 0;
  async function walk(current: string): Promise<void> {
    if (count >= limit) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (count >= limit) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        count += 1;
      }
    }
  }
  await walk(dir);
  return count;
}

async function withSkillLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = skillWriteQueue.get(key);
  const pending = previous ? previous.then(fn, fn) : fn();
  skillWriteQueue.set(key, pending);
  try {
    return await pending;
  } finally {
    if (skillWriteQueue.get(key) === pending) skillWriteQueue.delete(key);
  }
}

async function writeTextAtomic(
  targetPath: string,
  content: string,
  guard?: { validate?: () => Promise<void>; beforeReplace?: () => void },
): Promise<void> {
  await withSkillLock(targetPath, async () => {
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
    if (unresolved) throw new HTTPException(403, { message: "项目技能目录路径无法验证" });
    return undefined;
  }
  const info = await stat(canonical).catch(fileError);
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new HTTPException(409, { message: "项目技能路径类型无效" });
  }
  return canonical;
}

function makeSkillId(scope: SkillScope, filePath: string): string {
  return createHash("sha256").update(`${scope}:${toPosixPath(filePath)}`).digest("hex").slice(0, 16);
}

interface ParsedImportPayload {
  scope: SkillScope;
  projectId?: string;
  overwrite: boolean;
  files: Array<{ path: string; data: Buffer }>;
}

async function parseSkillImportRequest(request: Request): Promise<ParsedImportPayload> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType) || !request.body) {
    throw new HTTPException(400, { message: "请使用表单文件方式导入技能" });
  }
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": contentType },
      preservePath: true,
      defParamCharset: "utf8",
      limits: {
        files: MAX_IMPORT_FILES + 20,
        fields: MAX_IMPORT_FILES + 30,
        fileSize: MAX_IMPORT_TOTAL_BYTES,
      },
    });
  } catch {
    throw new HTTPException(400, { message: "导入请求格式无效" });
  }

  let scope: SkillScope = "global";
  let projectId: string | undefined;
  let overwrite = false;
  const submittedPaths: string[] = [];
  const uploadedFiles: Array<{ filename: string; data: Buffer }> = [];
  let totalBytes = 0;
  let failure: HTTPException | undefined;

  parser.on("field", (field, value) => {
    if (field === "scope") {
      if (value === "project" || value === "global") scope = value;
      else failure ??= new HTTPException(400, { message: "无效的导入作用域" });
    } else if (field === "projectId") {
      const trimmed = value.trim();
      if (trimmed) projectId = trimmed;
    } else if (field === "overwrite") {
      overwrite = value === "true" || value === "1";
    } else if (field === "paths" || field === "paths[]") {
      submittedPaths.push(value);
    }
  });

  parser.on("filesLimit", () => {
    failure ??= new HTTPException(400, { message: `导入文件数超过上限（最多 ${MAX_IMPORT_FILES} 个）` });
  });

  parser.on("file", (field, stream, info) => {
    if (field !== "files" && field !== "files[]" && field !== "file") {
      stream.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let truncated = false;
    stream.on("limit", () => {
      truncated = true;
      failure ??= new HTTPException(400, { message: "导入技能总大小超过 10MB 上限" });
    });
    stream.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        failure ??= new HTTPException(400, { message: "导入技能总大小超过 10MB 上限" });
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (truncated || failure) return;
      uploadedFiles.push({
        filename: info.filename || "",
        data: Buffer.concat(chunks),
      });
    });
    stream.on("error", () => {
      failure ??= new HTTPException(400, { message: "读取导入文件失败" });
    });
  });

  try {
    await pipeline(Readable.fromWeb(request.body), parser);
  } catch {
    failure ??= new HTTPException(400, { message: "导入请求解析失败" });
  }
  if (failure) throw failure;
  if (uploadedFiles.length === 0) {
    throw new HTTPException(400, { message: "请选择要导入的技能文件或文件夹" });
  }

  const normalizedFiles: Array<{ path: string; data: Buffer }> = [];
  for (let i = 0; i < uploadedFiles.length; i++) {
    const rawPath = (submittedPaths[i] || uploadedFiles[i].filename || "").replace(/\\/g, "/").trim();
    if (!rawPath || rawPath.includes("\0") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
      throw new HTTPException(400, { message: "导入文件路径不合法" });
    }
    const segments = rawPath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === "." || seg === ".." || /[\x00-\x1f\x7f]/.test(seg) || Buffer.byteLength(seg) > 255)
    ) {
      throw new HTTPException(400, { message: "导入文件路径包含非法片段" });
    }
    const base = segments[segments.length - 1].toLowerCase();
    if (
      IGNORED_IMPORT_NAMES.has(base) ||
      base.startsWith("._") ||
      segments.some((seg) => seg === "__MACOSX" || seg === ".git")
    ) {
      continue;
    }
    normalizedFiles.push({ path: segments.join("/"), data: uploadedFiles[i].data });
  }

  if (normalizedFiles.length === 0) {
    throw new HTTPException(400, { message: "未在导入内容中找到有效技能文件" });
  }
  if (normalizedFiles.length > MAX_IMPORT_FILES) {
    throw new HTTPException(400, { message: `导入文件数超过上限（最多 ${MAX_IMPORT_FILES} 个）` });
  }

  return { scope, projectId, overwrite, files: normalizedFiles };
}

export function skillRoutes(options: SkillRoutesOptions): Hono {
  const { agentDir, cwd } = options;
  const app = new Hono();
  const globalSkillsRoot = join(agentDir, "skills");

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

  async function discoverSkills(project?: { rootPath: string; trusted: boolean }): Promise<DiscoveredSkill[]> {
    const effectiveCwd = project ? project.rootPath : cwd;
    const effectiveTrusted = project ? project.trusted : false;
    if (project && project.trusted) {
      const piDir = await existingProjectPath(project.rootPath, ".pi", true);
      if (piDir) {
        await existingProjectPath(project.rootPath, join(".pi", "skills"), true);
      }
    }

    const settingsManager = SettingsManager.create(effectiveCwd, agentDir, { projectTrusted: effectiveTrusted });
    const packageManager = new DefaultPackageManager({ cwd: effectiveCwd, agentDir, settingsManager });
    const resolved = await packageManager.resolve();

    const canonicalGlobalSkills = await realpath(globalSkillsRoot).catch(() => globalSkillsRoot);
    const projectSkillsRoot = project ? join(project.rootPath, ".pi", "skills") : undefined;
    const canonicalProjectSkills = projectSkillsRoot
      ? await realpath(projectSkillsRoot).catch(() => projectSkillsRoot)
      : undefined;

    const rawDiscovered: Array<{
      filePath: string;
      baseDir: string;
      scope: SkillScope;
      origin: SkillOrigin;
      enabled: boolean;
      name: string;
      description: string;
      disableModelInvocation: boolean;
      isSkillDir: boolean;
      skillRoot: string;
      fileCount: number;
    }> = [];

    for (const resource of resolved.skills) {
      const scope: SkillScope = resource.metadata.scope === "project" ? "project" : "global";
      if (scope === "project" && (!project || !project.trusted)) continue;
      const filePath = resource.path;
      const canonicalFile = await realpath(filePath).catch(() => filePath);
      let origin: SkillOrigin;
      if (resource.metadata.origin === "package") {
        origin = "package";
      } else if (
        (scope === "global" && isInsideDir(canonicalGlobalSkills, canonicalFile)) ||
        (scope === "project" && canonicalProjectSkills !== undefined && isInsideDir(canonicalProjectSkills, canonicalFile))
      ) {
        origin = "managed";
      } else {
        origin = "agents";
      }

      const rawText = await readFile(filePath, "utf8").catch(() => undefined);
      if (rawText === undefined) continue;
      let frontmatter: Record<string, unknown> = {};
      try {
        frontmatter = parseFrontmatter<Record<string, unknown>>(rawText).frontmatter ?? {};
      } catch {
        continue;
      }

      const isSkillDir = basename(filePath) === "SKILL.md";
      const skillRoot = isSkillDir ? dirname(filePath) : filePath;
      const fallbackName = isSkillDir ? basename(skillRoot) : basename(filePath, extname(filePath));
      const name = typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : fallbackName;
      const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
      if (!isSkillDir && !description) continue;
      const disableModelInvocation = frontmatter["disable-model-invocation"] === true;
      const fileCount = isSkillDir ? await countSkillFiles(skillRoot) : 1;
      const baseDir =
        resource.metadata.baseDir ?? (scope === "project" && project ? join(project.rootPath, ".pi") : agentDir);

      rawDiscovered.push({
        filePath,
        baseDir,
        scope,
        origin,
        enabled: resource.enabled,
        name,
        description,
        disableModelInvocation,
        isSkillDir,
        skillRoot,
        fileCount,
      });
    }

    const enabledProjectNames = new Set(
      rawDiscovered.filter((item) => item.scope === "project" && item.enabled).map((item) => item.name),
    );

    return rawDiscovered
      .map((entry) => {
        const id = makeSkillId(entry.scope, entry.filePath);
        const toggleable = entry.origin !== "package";
        const managed = entry.origin === "managed";
        return {
          filePath: entry.filePath,
          baseDir: entry.baseDir,
          isSkillDir: entry.isSkillDir,
          skillRoot: entry.skillRoot,
          item: {
            id,
            name: entry.name,
            description: entry.description,
            scope: entry.scope,
            origin: entry.origin,
            enabled: entry.enabled,
            disableModelInvocation: entry.disableModelInvocation,
            editable: managed,
            deletable: managed,
            toggleable,
            fileCount: entry.fileCount,
            shadowedByProject: entry.scope === "global" && enabledProjectNames.has(entry.name),
          },
        } satisfies DiscoveredSkill;
      })
      .sort((a, b) => {
        if (a.item.scope !== b.item.scope) return a.item.scope === "project" ? -1 : 1;
        return a.item.name.localeCompare(b.item.name);
      });
  }

  async function updateSkillEnabledInSettings(
    target: DiscoveredSkill,
    allDiscovered: DiscoveredSkill[],
    enabled: boolean,
    project?: { rootPath: string; trusted: boolean },
    projectId?: string,
  ) {
    let settingsPath: string;
    let guard: { validate: () => Promise<void>; beforeReplace?: () => void } | undefined;

    if (target.item.scope === "project") {
      if (!project || !projectId) throw new HTTPException(400, { message: "修改项目技能需要指定项目" });
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再修改项目技能状态" });
      const piDir = await ensureProjectDirectory(project.rootPath, ".pi");
      const existingSettings = await existingProjectPath(project.rootPath, join(".pi", "settings.json"), false);
      settingsPath = existingSettings ?? join(piDir, "settings.json");
      if (existingSettings) {
        guard = {
          validate: async () => {
            const refreshed = await resolveProject(projectId);
            ensureTrustUnchanged(refreshed);
            if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
            const current = await existingProjectPath(refreshed.rootPath, join(".pi", "settings.json"), false);
            if (current !== existingSettings) throw new HTTPException(409, { message: "项目配置已改变，请重试" });
          },
          beforeReplace: () => ensureTrustUnchanged(project),
        };
      }
    } else {
      settingsPath = join(agentDir, "settings.json");
    }

    const filePathPosix = toPosixPath(target.filePath);
    const parentPosix = target.isSkillDir ? toPosixPath(dirname(target.filePath)) : undefined;
    const relPosix = toPosixPath(relative(target.baseDir, target.filePath));
    const parentRelPosix = target.isSkillDir ? toPosixPath(relative(target.baseDir, dirname(target.filePath))) : undefined;
    const sameScopePeers = allDiscovered.filter(
      (other) => other.item.scope === target.item.scope && other.filePath !== target.filePath,
    );

    const matchesExactFile = (normalized: string) =>
      normalized === filePathPosix || (parentPosix !== undefined && normalized === parentPosix);
    const matchesRelativeFile = (normalized: string) =>
      normalized === relPosix || (parentRelPosix !== undefined && normalized === parentRelPosix);

    await updateJson<Record<string, unknown>>(
      settingsPath,
      {},
      (current) => {
        if (!isObject(current)) throw new HTTPException(409, { message: "技能配置文件必须是 JSON 对象" });
        const existing = Array.isArray(current.skills)
          ? current.skills.filter((entry): entry is string => typeof entry === "string")
          : [];
        const nextSkills: string[] = [];
        const preserveDisabledPeers = new Set<string>();

        for (const pattern of existing) {
          const prefix = pattern[0];
          if (prefix === "+" || prefix === "-") {
            const normalized = normalizeExactPattern(pattern.slice(1));
            if (matchesExactFile(normalized)) {
              continue;
            }
            if (enabled && prefix === "-" && matchesRelativeFile(normalized)) {
              for (const peer of sameScopePeers) {
                if (peer.item.enabled) continue;
                const peerRel = toPosixPath(relative(peer.baseDir, peer.filePath));
                const peerParentRel = peer.isSkillDir ? toPosixPath(relative(peer.baseDir, dirname(peer.filePath))) : undefined;
                if (normalized === peerRel || (peerParentRel !== undefined && normalized === peerParentRel)) {
                  preserveDisabledPeers.add(toPosixPath(peer.filePath));
                }
              }
              continue;
            }
          }
          nextSkills.push(pattern);
        }

        for (const peerPosix of preserveDisabledPeers) {
          const entry = `-${peerPosix}`;
          if (!nextSkills.includes(entry)) nextSkills.push(entry);
        }

        if (!enabled) {
          nextSkills.push(`-${filePathPosix}`);
        } else {
          // If a broad `!` exclude pattern exists, force-include this exact skill path.
          const hasBroadExclude = nextSkills.some((pattern) => pattern.startsWith("!"));
          if (hasBroadExclude) {
            nextSkills.push(`+${filePathPosix}`);
          }
        }

        const next = { ...current };
        if (nextSkills.length > 0) {
          next.skills = nextSkills;
        } else if (Object.hasOwn(next, "skills")) {
          delete next.skills;
        }
        return next;
      },
      guard,
    );
  }

  async function cleanupSkillOverrides(
    target: DiscoveredSkill,
    project?: { rootPath: string; trusted: boolean },
    projectId?: string,
  ) {
    const settingsPath =
      target.item.scope === "project" && project
        ? await existingProjectPath(project.rootPath, join(".pi", "settings.json"), false)
        : existsSync(join(agentDir, "settings.json"))
          ? join(agentDir, "settings.json")
          : undefined;
    if (!settingsPath) return;

    const filePathPosix = toPosixPath(target.filePath);
    const parentPosix = target.isSkillDir ? toPosixPath(dirname(target.filePath)) : undefined;
    const guard =
      target.item.scope === "project" && project && projectId
        ? {
            validate: async () => {
              const refreshed = await resolveProject(projectId);
              ensureTrustUnchanged(refreshed);
              if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
              const current = await existingProjectPath(refreshed.rootPath, join(".pi", "settings.json"), false);
              if (current !== settingsPath) throw new HTTPException(409, { message: "项目配置已改变，请重试" });
            },
            beforeReplace: () => ensureTrustUnchanged(project),
          }
        : undefined;

    await updateJson<Record<string, unknown>>(
      settingsPath,
      {},
      (current) => {
        if (!isObject(current) || !Array.isArray(current.skills)) return current;
        const filtered = current.skills.filter((entry): entry is string => {
          if (typeof entry !== "string") return false;
          if (!entry.startsWith("+") && !entry.startsWith("-")) return true;
          const normalized = normalizeExactPattern(entry.slice(1));
          return normalized !== filePathPosix && normalized !== parentPosix;
        });
        const next = { ...current };
        if (filtered.length > 0) next.skills = filtered;
        else delete next.skills;
        return next;
      },
      guard,
    ).catch(() => undefined);
  }

  app.get("/api/settings/skills", async (c) => {
    const projectId = c.req.query("projectId");
    let project: { rootPath: string; trusted: boolean } | undefined;
    if (projectId !== undefined && projectId !== "") {
      project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
    }
    const discovered = await discoverSkills(project);
    return c.json({
      skills: discovered.map((entry) => entry.item),
      canWriteProject: Boolean(project?.trusted),
    });
  });

  app.get("/api/settings/skills/:id", async (c) => {
    const id = c.req.param("id");
    const projectId = c.req.query("projectId");
    let project: { rootPath: string; trusted: boolean } | undefined;
    if (projectId !== undefined && projectId !== "") {
      project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
    }
    const discovered = await discoverSkills(project);
    const found = discovered.find((entry) => entry.item.id === id);
    if (!found) throw new HTTPException(404, { message: "找不到指定的技能" });
    const raw = await readFile(found.filePath, "utf8").catch(fileError);
    const { body } = parseFrontmatter(raw);
    return c.json({
      ...found.item,
      content: body,
    } satisfies SkillDetail);
  });

  app.put("/api/settings/skills/:id/enabled", async (c) => {
    const id = c.req.param("id");
    const body = await jsonObject(c);
    if (typeof body.enabled !== "boolean") {
      throw new HTTPException(400, { message: "需要布尔类型的 enabled 状态" });
    }
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const project = projectId ? await resolveProject(projectId) : undefined;
    if (project) ensureTrustUnchanged(project);

    const discovered = await discoverSkills(project);
    const target = discovered.find((entry) => entry.item.id === id);
    if (!target) throw new HTTPException(404, { message: "找不到指定的技能" });
    if (!target.item.toggleable) {
      throw new HTTPException(400, { message: "扩展包提供的技能无法在此单独启停" });
    }

    await updateSkillEnabledInSettings(target, discovered, body.enabled, project, projectId);
    const notifyProjectId = target.item.scope === "project" ? projectId : undefined;
    options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, notifyProjectId);
    options.onConfigChanged?.("skills", notifyProjectId);
    return c.json({ id, enabled: body.enabled });
  });

  app.post("/api/settings/skills", async (c) => {
    const body = await jsonObject(c);
    const name = validateSkillName(body.name);
    const description = validateSkillDescription(body.description);
    const content = validateSkillContent(body.content ?? "");
    const disableModelInvocation = body.disableModelInvocation === true;
    const scope: SkillScope = body.scope === "project" ? "project" : "global";
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;

    const markdown = serializeSkillMarkdown({
      name,
      description,
      disableModelInvocation,
      content,
    });

    if (scope === "project") {
      if (!projectId) throw new HTTPException(400, { message: "项目技能需要指定项目" });
      const project = await resolveProject(projectId);
      ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再新建项目技能" });
      const skillsDir = await ensureProjectDirectory(project.rootPath, join(".pi", "skills"));
      const existingDir = await existingProjectPath(project.rootPath, join(".pi", "skills", name), true);
      const existingSingle = await existingProjectPath(project.rootPath, join(".pi", "skills", `${name}.md`), false);
      if (existingDir || existingSingle) {
        throw new HTTPException(409, { message: `项目技能「${name}」已存在` });
      }
      const skillDir = await ensureProjectDirectory(project.rootPath, join(".pi", "skills", name));
      const targetFile = join(skillDir, "SKILL.md");
      await writeTextAtomic(targetFile, markdown, {
        validate: async () => {
          const refreshed = await resolveProject(projectId);
          ensureTrustUnchanged(refreshed);
          if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
          const currentSkillsDir = await ensureProjectDirectory(refreshed.rootPath, join(".pi", "skills"));
          if (currentSkillsDir !== skillsDir) throw new HTTPException(409, { message: "项目技能目录已改变，请重试" });
        },
        beforeReplace: () => ensureTrustUnchanged(project),
      });
      options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, projectId);
      options.onConfigChanged?.("skills", projectId);
      const discovered = await discoverSkills(project);
      const created = discovered.find((entry) => entry.item.scope === "project" && entry.item.name === name);
      return c.json(created?.item ?? { id: makeSkillId("project", targetFile), name, description, scope: "project" }, 201);
    }

    await mkdir(globalSkillsRoot, { recursive: true, mode: 0o700 });
    const skillDir = join(globalSkillsRoot, name);
    const singleFile = join(globalSkillsRoot, `${name}.md`);
    if (existsSync(skillDir) || existsSync(singleFile)) {
      throw new HTTPException(409, { message: `全局技能「${name}」已存在` });
    }
    const targetFile = join(skillDir, "SKILL.md");
    await writeTextAtomic(targetFile, markdown);
    options.notify?.({ customType: "rspi-settings", data: { section: "skills" } });
    options.onConfigChanged?.("skills");
    const discovered = await discoverSkills(projectId ? await resolveProject(projectId) : undefined);
    const created = discovered.find((entry) => entry.item.scope === "global" && entry.item.name === name);
    return c.json(created?.item ?? { id: makeSkillId("global", targetFile), name, description, scope: "global" }, 201);
  });

  app.put("/api/settings/skills/:id", async (c) => {
    const id = c.req.param("id");
    const body = await jsonObject(c);
    const description = validateSkillDescription(body.description);
    const content = validateSkillContent(body.content ?? "");
    const disableModelInvocation = body.disableModelInvocation === true;
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const project = projectId ? await resolveProject(projectId) : undefined;
    if (project) ensureTrustUnchanged(project);

    const discovered = await discoverSkills(project);
    const target = discovered.find((entry) => entry.item.id === id);
    if (!target) throw new HTTPException(404, { message: "找不到指定的技能" });
    if (!target.item.editable) {
      throw new HTTPException(403, { message: "该技能来源不支持在此编辑" });
    }

    if (target.item.scope === "project") {
      if (!project || !projectId || !project.trusted) {
        throw new HTTPException(403, { message: "请先信任当前项目，再编辑项目技能" });
      }
      const canonical = await resolveAllowedFile(project.rootPath, target.filePath);
      const skillsRoot = await resolveAllowedFile(project.rootPath, join(".pi", "skills"));
      if (!isInsideDir(skillsRoot, canonical)) {
        throw new HTTPException(403, { message: "技能文件路径超出托管目录" });
      }
    } else {
      const canonical = await resolveAllowedFile(globalSkillsRoot, target.filePath);
      const canonicalRoot = await realpath(globalSkillsRoot).catch(fileError);
      if (!isInsideDir(canonicalRoot, canonical)) {
        throw new HTTPException(403, { message: "技能文件路径超出托管目录" });
      }
    }

    const existingRaw = await readFile(target.filePath, "utf8").catch(fileError);
    const { frontmatter: existingFrontmatter } = parseFrontmatter<Record<string, unknown>>(existingRaw);
    const markdown = serializeSkillMarkdown({
      name: target.item.name,
      description,
      disableModelInvocation,
      content,
      extraFrontmatter: isObject(existingFrontmatter) ? existingFrontmatter : undefined,
    });

    const guard =
      target.item.scope === "project" && project && projectId
        ? {
            validate: async () => {
              const refreshed = await resolveProject(projectId);
              ensureTrustUnchanged(refreshed);
              if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
              const canonical = await resolveAllowedFile(refreshed.rootPath, target.filePath);
              const skillsRoot = await resolveAllowedFile(refreshed.rootPath, join(".pi", "skills"));
              if (!isInsideDir(skillsRoot, canonical)) throw new HTTPException(403, { message: "技能路径已改变" });
            },
            beforeReplace: () => ensureTrustUnchanged(project),
          }
        : undefined;

    await writeTextAtomic(target.filePath, markdown, guard);
    const notifyProjectId = target.item.scope === "project" ? projectId : undefined;
    options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, notifyProjectId);
    options.onConfigChanged?.("skills", notifyProjectId);

    const refreshedList = await discoverSkills(project);
    const updated = refreshedList.find((entry) => entry.item.id === id);
    return c.json({
      ...(updated?.item ?? target.item),
      description,
      disableModelInvocation,
      content: content.trim(),
    } satisfies SkillDetail);
  });

  app.delete("/api/settings/skills/:id", async (c) => {
    const id = c.req.param("id");
    const projectId = c.req.query("projectId") || undefined;
    const project = projectId ? await resolveProject(projectId) : undefined;
    if (project) ensureTrustUnchanged(project);

    const discovered = await discoverSkills(project);
    const target = discovered.find((entry) => entry.item.id === id);
    if (!target) throw new HTTPException(404, { message: "找不到指定的技能" });
    if (!target.item.deletable) {
      throw new HTTPException(403, { message: "该技能来源不支持在此删除" });
    }

    const managedRoot =
      target.item.scope === "project" && project ? join(project.rootPath, ".pi", "skills") : globalSkillsRoot;
    if (target.item.scope === "project") {
      if (!project || !project.trusted) {
        throw new HTTPException(403, { message: "请先信任当前项目，再删除项目技能" });
      }
      await resolveAllowedFile(project.rootPath, join(".pi", "skills"));
    }

    const canonicalRoot = await realpath(managedRoot).catch(fileError);
    const canonicalTarget = await realpath(target.skillRoot).catch(fileError);
    if (!isInsideDir(canonicalRoot, canonicalTarget)) {
      throw new HTTPException(403, { message: "技能路径超出托管目录" });
    }
    const linkInfo = await lstat(target.skillRoot).catch(fileError);
    if (linkInfo.isSymbolicLink()) {
      throw new HTTPException(403, { message: "不支持删除符号链接技能" });
    }
    if (project) ensureTrustUnchanged(project);

    await rm(canonicalTarget, { recursive: target.isSkillDir, force: false }).catch(fileError);
    await cleanupSkillOverrides(target, project, projectId);

    const notifyProjectId = target.item.scope === "project" ? projectId : undefined;
    options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, notifyProjectId);
    options.onConfigChanged?.("skills", notifyProjectId);
    return c.body(null, 204);
  });

  app.post("/api/settings/skills/import", async (c) => {
    const parsed = await parseSkillImportRequest(c.req.raw);
    let project: { rootPath: string; trusted: boolean } | undefined;
    let managedRoot: string;

    if (parsed.scope === "project") {
      if (!parsed.projectId) throw new HTTPException(400, { message: "导入到当前项目需要指定项目" });
      project = await resolveProject(parsed.projectId);
      ensureTrustUnchanged(project);
      if (!project.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再导入项目技能" });
      managedRoot = await ensureProjectDirectory(project.rootPath, join(".pi", "skills"));
    } else {
      if (parsed.projectId) {
        project = await resolveProject(parsed.projectId);
        ensureTrustUnchanged(project);
      }
      await mkdir(globalSkillsRoot, { recursive: true, mode: 0o700 });
      managedRoot = await realpath(globalSkillsRoot).catch(fileError);
    }

    // Determine single .md file import vs folder import
    const isSingleMarkdown =
      parsed.files.length === 1 &&
      !parsed.files[0].path.includes("/") &&
      parsed.files[0].path.toLowerCase().endsWith(".md");

    let skillName: string;
    let filesToStage: Array<{ relPath: string; data: Buffer }>;

    if (isSingleMarkdown) {
      const file = parsed.files[0];
      const rawText = file.data.toString("utf8");
      if (Buffer.byteLength(rawText, "utf8") > MAX_CONTENT_BYTES) {
        throw new HTTPException(400, { message: "技能文件内容过长" });
      }
      let frontmatter: Record<string, unknown> = {};
      let body = rawText;
      try {
        const result = parseFrontmatter<Record<string, unknown>>(rawText);
        frontmatter = isObject(result.frontmatter) ? result.frontmatter : {};
        body = result.body;
      } catch {
        throw new HTTPException(400, { message: "技能文件前置配置解析失败" });
      }
      const rawName =
        typeof frontmatter.name === "string" && frontmatter.name.trim()
          ? frontmatter.name.trim()
          : slugifySkillName(basename(file.path, extname(file.path)));
      skillName = validateSkillName(rawName);
      const description =
        typeof frontmatter.description === "string" && frontmatter.description.trim()
          ? validateSkillDescription(frontmatter.description)
          : extractFallbackDescription(body, skillName);
      const disableModelInvocation = frontmatter["disable-model-invocation"] === true;
      const serialized = serializeSkillMarkdown({
        name: skillName,
        description,
        disableModelInvocation,
        content: body,
        extraFrontmatter: frontmatter,
      });
      filesToStage = [{ relPath: "SKILL.md", data: Buffer.from(serialized, "utf8") }];
    } else {
      // Strip common top-level directory prefix (typical of browser webkitdirectory uploads)
      const firstSegments = new Set(parsed.files.map((item) => item.path.split("/")[0]));
      let topDirName = "";
      let strippedFiles = parsed.files.map((item) => ({ relPath: item.path, data: item.data }));
      if (firstSegments.size === 1 && parsed.files.every((item) => item.path.includes("/"))) {
        topDirName = parsed.files[0].path.split("/")[0];
        strippedFiles = parsed.files.map((item) => ({
          relPath: item.path.slice(topDirName.length + 1),
          data: item.data,
        }));
      }

      const skillDoc = strippedFiles.find((item) => item.relPath === "SKILL.md");
      if (!skillDoc) {
        throw new HTTPException(400, { message: "导入的技能文件夹根目录下必须包含 SKILL.md" });
      }
      const rawText = skillDoc.data.toString("utf8");
      let frontmatter: Record<string, unknown>;
      try {
        const result = parseFrontmatter<Record<string, unknown>>(rawText);
        frontmatter = isObject(result.frontmatter) ? result.frontmatter : {};
      } catch {
        throw new HTTPException(400, { message: "SKILL.md 前置配置解析失败" });
      }
      const rawName =
        typeof frontmatter.name === "string" && frontmatter.name.trim()
          ? frontmatter.name.trim()
          : slugifySkillName(topDirName);
      skillName = validateSkillName(rawName);
      validateSkillDescription(frontmatter.description);

      // Deduplicate & validate relative paths
      const seenPaths = new Set<string>();
      filesToStage = [];
      for (const file of strippedFiles) {
        const cleaned = posix.normalize(file.relPath);
        if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.startsWith("/")) {
          throw new HTTPException(400, { message: "导入文件夹包含非法相对路径" });
        }
        if (seenPaths.has(cleaned)) continue;
        seenPaths.add(cleaned);
        filesToStage.push({ relPath: cleaned, data: file.data });
      }
    }

    const destDir = join(managedRoot, skillName);
    const singleConflict = join(managedRoot, `${skillName}.md`);

    await withSkillLock(destDir, async () => {
      if (parsed.scope === "project" && project && parsed.projectId) {
        const refreshed = await resolveProject(parsed.projectId);
        ensureTrustUnchanged(refreshed);
        if (!refreshed.trusted) throw new HTTPException(409, { message: "项目信任状态已改变，请重试" });
        const currentRoot = await ensureProjectDirectory(refreshed.rootPath, join(".pi", "skills"));
        if (currentRoot !== managedRoot) throw new HTTPException(409, { message: "项目技能目录已改变，请重试" });
      }

      const destExists = existsSync(destDir);
      const singleExists = existsSync(singleConflict);
      if ((destExists || singleExists) && !parsed.overwrite) {
        throw new HTTPException(409, { message: `同名技能「${skillName}」已存在，请勾选覆盖同名技能后重试` });
      }
      if (destExists) {
        const destInfo = await lstat(destDir).catch(fileError);
        if (destInfo.isSymbolicLink() || !destInfo.isDirectory()) {
          throw new HTTPException(403, { message: "目标技能路径无效" });
        }
      }

      const stageDir = join(managedRoot, `.import-${randomUUID()}`);
      const backupDir = join(managedRoot, `.backup-${randomUUID()}`);
      let movedOld = false;
      try {
        await mkdir(stageDir, { recursive: true, mode: 0o700 });
        for (const file of filesToStage) {
          const targetPath = join(stageDir, ...file.relPath.split("/"));
          if (!isInsideDir(stageDir, targetPath)) {
            throw new HTTPException(400, { message: "导入文件路径越界" });
          }
          await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
          await writeFile(targetPath, file.data, { flag: "wx", mode: 0o600 });
        }
        if (project) ensureTrustUnchanged(project);
        if (destExists) {
          await rename(destDir, backupDir);
          movedOld = true;
        }
        await rename(stageDir, destDir);
        if (movedOld) {
          await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (singleExists) {
          const singleInfo = await lstat(singleConflict).catch(() => undefined);
          if (singleInfo?.isFile() && !singleInfo.isSymbolicLink()) {
            await rm(singleConflict, { force: true }).catch(() => undefined);
          }
        }
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        if (movedOld && !existsSync(destDir) && existsSync(backupDir)) {
          await rename(backupDir, destDir).catch(() => undefined);
        }
        throw error;
      }
    });

    const notifyProjectId = parsed.scope === "project" ? parsed.projectId : undefined;
    options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, notifyProjectId);
    options.onConfigChanged?.("skills", notifyProjectId);

    const discovered = await discoverSkills(project);
    const imported = discovered.find((entry) => entry.item.scope === parsed.scope && entry.item.name === skillName);
    return c.json(
      imported?.item ?? {
        id: makeSkillId(parsed.scope, join(destDir, "SKILL.md")),
        name: skillName,
        scope: parsed.scope,
      },
      201,
    );
  });

  return app;
}

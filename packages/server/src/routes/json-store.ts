import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isValidGlobalConfig } from "@rspi/core";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { fileError, resolveAllowedFile } from "../files/paths.js";

export const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
export const validateSafeId = (id: unknown, message: string): string => { if (typeof id !== "string" || !SAFE_ID_RE.test(id) || RESERVED_KEYS.has(id)) throw new HTTPException(400, { message }); return id; };
export const stampPaths = async (paths: string[]) => (await Promise.all(paths.map((p) => stat(p).then((s) => `${s.ino}:${s.mtimeMs}:${s.size}`).catch(() => "")))).join("|");

export function mergeSecretMap(existing: Record<string, string> | undefined, incoming: unknown, label = "请求头") {
  if (incoming === undefined) return existing;
  if (!isObject(incoming)) throw new HTTPException(400, { message: `${label}格式无效` });
  const next: Record<string, string> = {};
  for (const [k0, v] of Object.entries(incoming)) {
    const k = k0.trim(); if (!k || RESERVED_KEYS.has(k) || v === null) continue;
    if (typeof v !== "string") throw new HTTPException(400, { message: `${label}「${k}」的值必须是字符串` });
    if (v !== "") next[k] = v; else if (existing && Object.hasOwn(existing, k)) next[k] = existing[k];
  }
  return Object.keys(next).length ? next : undefined;
}

export async function readText(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (c === "ENOENT") return undefined;
    if (c === "EISDIR") throw new HTTPException(409, { message: "配置文件路径是目录而非普通文件" });
    throw e;
  }
}

const parseJson = <T>(text: string | undefined, fallback: T) => {
  if (text === undefined) return { value: fallback, bom: "" };
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { value: JSON.parse(text.slice(bom.length)) as T, bom };
};
export const readJson = async <T>(path: string, fallback: T): Promise<T> => parseJson(await readText(path), fallback).value;

const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const changed = () => new HTTPException(409, { message: "配置文件已改变，请重试" });
function fileChanged(e: unknown): never { if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw changed(); throw e; }

const fileLocks = new Map<string, Promise<unknown>>();
export async function withFileLock<T>(targetPath: string, run: () => Promise<T>): Promise<T> {
  const abs = resolve(targetPath), key = (await realpath(abs).catch(() => undefined)) ?? join(await realpath(dirname(abs)).catch(() => dirname(abs)), basename(abs));
  const prev = fileLocks.get(key), pending = prev ? prev.then(run, run) : run();
  fileLocks.set(key, pending);
  try { return await pending; } finally { if (fileLocks.get(key) === pending) fileLocks.delete(key); }
}

export interface FileWriteGuard { validate?(): Promise<void>; beforeReplace?(): void; existingOnly?: boolean }

async function readExisting(path: string) {
  const parentPath = dirname(path), parent = await lstat(parentPath).catch(fileChanged);
  const sameParent = () => { try { const c = lstatSync(parentPath); return c.isDirectory() && sameFile(c, parent) && realpathSync(parentPath) === parentPath; } catch { return false; } };
  if (!sameParent()) throw changed();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileChanged);
  try {
    const orig = await handle.stat();
    const check = () => { try { if (!sameParent()) throw changed(); const c = lstatSync(path); if (!c.isFile() || !sameFile(c, orig) || c.size !== orig.size || c.mtimeMs !== orig.mtimeMs || c.ctimeMs !== orig.ctimeMs) throw changed(); } catch (e) { fileChanged(e); } };
    check(); return { text: await handle.readFile("utf8"), check, sameParent };
  } finally { await handle.close(); }
}

async function writeAtomic<T>(path: string, build: (existingText?: string) => Promise<{ content: string; result: T }>, guard?: FileWriteGuard, requireExisting = false): Promise<T> {
  return withFileLock(path, async () => {
    await guard?.validate?.();
    const existing = requireExisting ? await readExisting(path) : undefined, { content, result } = await build(existing?.text);
    if (existing) existing.check(); else await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      await guard?.validate?.();
      if (existing) { guard?.beforeReplace?.(); existing.check(); renameSync(tmp, path); }
      else if (guard?.beforeReplace) { guard.beforeReplace(); renameSync(tmp, path); }
      else await rename(tmp, path);
    } finally { if (!existing || existing.sameParent()) await rm(tmp, { force: true }).catch(() => undefined); }
    return result;
  });
}

export const atomicWriteText = (path: string, content: string, guard?: FileWriteGuard) => writeAtomic(path, async () => ({ content, result: undefined }), guard, false);
export const updateJson = <T>(path: string, fallback: T, update: (cur: T) => T, guard?: FileWriteGuard) => writeAtomic(path, async (ex) => {
  const { value: cur, bom } = parseJson(ex !== undefined ? ex : await readText(path), fallback), result = update(cur);
  return { content: bom + JSON.stringify(result, null, 2) + "\n", result };
}, guard, Boolean(guard && guard.existingOnly !== false));

export async function removeFileLocked(path: string, opts?: { recursive?: boolean; guard?: () => void }) {
  await withFileLock(path, async () => {
    opts?.guard?.();
    try { if (opts?.recursive) await rm(path, { recursive: true, force: false }); else await unlink(path); }
    catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (c === "ENOENT") return;
      if (c === "EISDIR") throw new HTTPException(409, { message: "配置文件路径是目录而非普通文件" });
      fileError(e);
    }
  });
}

export const updateRspiConfig = (agentDir: string, mutate: (cur: Record<string, unknown>) => Record<string, unknown>, suffix = "") =>
  updateJson<Record<string, unknown>>(join(agentDir, "rspi.json"), {}, (cur) => {
    if (!isObject(cur)) throw new HTTPException(409, { message: "全局配置必须是 JSON 对象" });
    const next = mutate(cur);
    if (!isValidGlobalConfig(next)) throw new HTTPException(409, { message: `全局配置中存在无效设置，请修正后再保存${suffix}` });
    return next;
  }).catch((e: unknown) => { if (e instanceof SyntaxError) throw new HTTPException(409, { message: `全局配置不是有效的 JSON，请修正后再保存${suffix}` }); throw e; });

export async function jsonObject(c: Context): Promise<Record<string, unknown>> {
  const v: unknown = await c.req.json().catch(() => null);
  if (!isObject(v)) throw new HTTPException(400, { message: "请求体应为 JSON 对象" });
  return v;
}

export async function existingProjectPath(rootPath: string, relPath: string, directory: boolean, label = "项目配置") {
  const canonical = await resolveAllowedFile(rootPath, relPath).catch((e: unknown) => (e instanceof HTTPException && e.status === 404 ? undefined : Promise.reject(e)));
  if (!canonical) {
    if (await lstat(join(rootPath, relPath)).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : fileError(e)))) throw new HTTPException(403, { message: `${label}路径无法验证` });
    return undefined;
  }
  const info = await stat(canonical).catch(fileError);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new HTTPException(409, { message: `${label}路径类型无效` });
  return canonical;
}

export interface ProjectScopeOptions { resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>; projectTrusted?: (rootPath: string) => boolean }

export function createScopeHelper(options: ProjectScopeOptions, trustChangedMessage = "项目信任状态已改变，请重试") {
  const resolveProject = async (projectId: string) => {
    if (!options.resolveProject) throw new HTTPException(404, { message: "项目不存在" });
    const project = await options.resolveProject(projectId);
    if (await realpath(project.rootPath).catch(fileError) !== project.rootPath) throw new HTTPException(403, { message: "项目根目录已改变" });
    return { rootPath: project.rootPath, trusted: project.trusted === true };
  };
  const ensureTrustUnchanged = (p: { rootPath: string; trusted: boolean }) => { if (options.projectTrusted && options.projectTrusted(p.rootPath) !== p.trusted) throw new HTTPException(409, { message: trustChangedMessage }); };
  const trustGuard = (pid: string, p: { rootPath: string; trusted: boolean }, check: (ref: { rootPath: string; trusted: boolean }) => Promise<void>): FileWriteGuard => ({
    validate: async () => { const ref = await resolveProject(pid); ensureTrustUnchanged(ref); if (!ref.trusted) throw new HTTPException(409, { message: trustChangedMessage }); await check(ref); },
    beforeReplace: () => ensureTrustUnchanged(p),
  });
  return { resolveProject, ensureTrustUnchanged, trustGuard };
}

import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { HTTPException } from "hono/http-exception";

const SEP_RE = /[/\\]/;
export const checkPath = (path: string) => {
  if (!path || path.includes("\0") || path.split(SEP_RE).includes("..")) throw new HTTPException(400, { message: "Invalid file path" });
};
export const contains = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
export const insideDir = (root: string, target: string) => target !== root && contains(root, target);

export function fileError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT": case "ENOTDIR": throw new HTTPException(404, { message: "File not found" });
    case "ELOOP": case "EPERM": case "EACCES": throw new HTTPException(403, { message: "File access denied" });
    case "ENAMETOOLONG": throw new HTTPException(400, { message: "File path too long" });
    default: throw error;
  }
}

export async function resolveAllowedFile(rootPath: string, path: string, dataRoots: readonly string[] = []): Promise<string> {
  checkPath(path);
  try {
    const project = await realpath(rootPath);
    const canonical = await realpath(isAbsolute(path) ? path : join(project, path));
    if (contains(project, canonical)) return canonical;
    for (const r of dataRoots) {
      try { if (contains(await realpath(r), canonical)) return canonical; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    throw new HTTPException(403, { message: "File outside allowed directories" });
  } catch (e) { fileError(e); }
}

export async function ensureProjectDirectory(rootPath: string, relativeDir: string): Promise<string> {
  checkPath(relativeDir);
  if (isAbsolute(relativeDir) || win32.isAbsolute(relativeDir) || /^[a-z]:/i.test(relativeDir)) {
    throw new HTTPException(400, { message: "Expected a project directory" });
  }
  try {
    const root = await realpath(rootPath);
    let dir = root;
    for (const part of relativeDir.split(SEP_RE).filter((s) => s && s !== ".")) {
      const next = join(dir, part);
      await mkdir(next, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
      const info = await lstat(next);
      if (info.isSymbolicLink()) throw new HTTPException(403, { message: "Directory cannot be a symlink" });
      if (!info.isDirectory()) throw new HTTPException(409, { message: "Expected a directory" });
      const resolved = await realpath(next);
      if (resolved !== next || !contains(root, resolved)) throw new HTTPException(403, { message: "Directory outside project" });
      dir = resolved;
    }
    return dir;
  } catch (e) { fileError(e); }
}

export async function openAllowedFile(root: string, path: string, dataRoots: readonly string[] = []) {
  const canonical = await resolveAllowedFile(root, path, dataRoots);
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileError);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new HTTPException(404, { message: "Expected a regular file" });
    const check = await stat(await resolveAllowedFile(root, path, dataRoots));
    if (info.dev !== check.dev || info.ino !== check.ino) throw new HTTPException(403, { message: "File changed while opening" });
    return { handle, size: info.size, canonical, info };
  } catch (e) { await handle.close(); fileError(e); }
}

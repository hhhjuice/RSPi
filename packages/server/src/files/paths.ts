import { constants } from "node:fs";
import { mkdir, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep, win32 } from "node:path";
import { HTTPException } from "hono/http-exception";

const pathSeparator = /[/\\]/;

function checkPath(path: string): void {
  if (!path || path.includes("\0") || path.split(pathSeparator).includes("..")) {
    throw new HTTPException(400, { message: "Invalid file path" });
  }
}

function contains(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function fileError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT":
    case "ENOTDIR":
      throw new HTTPException(404, { message: "File not found" });
    case "ELOOP":
    case "EPERM":
    case "EACCES":
      throw new HTTPException(403, { message: "File access denied" });
    case "ENAMETOOLONG":
      throw new HTTPException(400, { message: "File path too long" });
    default:
      throw error;
  }
}

export async function resolveAllowedFile(
  rootPath: string,
  path: string,
  dataRoots: readonly string[] = [],
): Promise<string> {
  checkPath(path);
  try {
    const project = await realpath(rootPath);
    const canonical = await realpath(isAbsolute(path) ? path : join(project, path));
    if (contains(project, canonical)) return canonical;
    for (const dataRoot of dataRoots) {
      try {
        if (contains(await realpath(dataRoot), canonical)) return canonical;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    throw new HTTPException(403, { message: "File outside allowed directories" });
  } catch (error) {
    fileError(error);
  }
}

export async function ensureProjectDirectory(rootPath: string, relativeDir: string): Promise<string> {
  checkPath(relativeDir);
  if (isAbsolute(relativeDir) || win32.isAbsolute(relativeDir) || /^[a-z]:/i.test(relativeDir)) {
    throw new HTTPException(400, { message: "Expected a project directory" });
  }
  try {
    const root = await realpath(rootPath);
    let directory = root;
    for (const part of relativeDir.split(pathSeparator).filter((segment) => segment && segment !== ".")) {
      directory = join(directory, part);
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      directory = await realpath(directory);
      if (!contains(root, directory)) {
        throw new HTTPException(403, { message: "Directory outside project" });
      }
      if (!(await stat(directory)).isDirectory()) {
        throw new HTTPException(409, { message: "Expected a directory" });
      }
    }
    return directory;
  } catch (error) {
    fileError(error);
  }
}

// Check the opened inode against the allowed path before transferring ownership to a stream.
export async function openAllowedFile(root: string, path: string, dataRoots: readonly string[] = []) {
  const canonical = await resolveAllowedFile(root, path, dataRoots);
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(fileError);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new HTTPException(404, { message: "Expected a regular file" });
    const check = await stat(await resolveAllowedFile(root, path, dataRoots));
    if (info.dev !== check.dev || info.ino !== check.ino) {
      throw new HTTPException(403, { message: "File changed while opening" });
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    fileError(error);
  }
}

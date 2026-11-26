import { randomUUID } from "node:crypto";
import { lstat, rename, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { getProjectPaths } from "@rspi/core/paths";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, openAllowedFile, resolveAllowedFile } from "./paths.js";

const memoryFiles = new Set(["project.md", "datasets.md", "lessons.md"]);

function memoryDirectory(root: string, file: string) {
  if (!memoryFiles.has(file)) throw new HTTPException(404, { message: "未知的项目记忆文件" });
  return getProjectPaths(root).memoryDir;
}

async function checkMemoryFile(root: string, directory: string, file: string) {
  const path = join(directory, file);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") fileError(error);
  });
  if (info && (!info.isFile() || await resolveAllowedFile(root, path) !== path)) {
    throw new HTTPException(403, { message: "项目记忆必须是目录内的普通文件" });
  }
  return path;
}

export async function readProjectMemory(root: string, file: string): Promise<string> {
  const memoryDir = memoryDirectory(root, file);
  try {
    const directory = await resolveAllowedFile(root, memoryDir);
    const path = await checkMemoryFile(root, directory, file);
    const { handle } = await openAllowedFile(root, path);
    try { return await handle.readFile("utf8"); }
    finally { await handle.close(); }
  } catch (error) {
    if (error instanceof HTTPException && error.status === 404) return "";
    throw error;
  }
}

export async function writeProjectMemory(root: string, file: string, content: string): Promise<void> {
  const memoryDir = memoryDirectory(root, file);
  const directory = await ensureProjectDirectory(root, relative(root, memoryDir));
  const destination = await checkMemoryFile(root, directory, file);
  const temporary = join(directory, `.memory-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    if (await resolveAllowedFile(root, memoryDir) !== directory) {
      throw new HTTPException(409, { message: "项目记忆目录已改变" });
    }
    await rename(temporary, destination);
  } catch (error) {
    fileError(error);
  } finally {
    await rm(temporary, { force: true });
  }
}

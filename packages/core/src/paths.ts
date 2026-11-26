import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, win32 } from "node:path";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function getAgentDir(): string {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".rspi");
  if (dir === "~" || dir.startsWith("~/")) return resolve(homedir(), dir.slice(2));
  return resolve(dir);
}

export function getProjectPaths(workspace: string) {
  const root = resolve(workspace);
  const piDir = join(root, ".pi");
  const stateDir = join(piDir, "rspi");
  return {
    workspace: root,
    piDir,
    configPath: join(piDir, "rspi.json"),
    sessionsDir: join(piDir, "sessions"),
    stateDir,
    memoryDir: join(stateDir, "memory"),
    assetsDir: join(stateDir, "assets"),
    dbPath: join(stateDir, "index.db"),
    outputsDir: join(root, "outputs"),
  };
}

export function getTaskDir(workspace: string, taskId: string): string {
  if (!taskId || taskId === "." || taskId === ".." || /[/\\\0]/.test(taskId) || /^[a-z]:/i.test(taskId)) {
    throw new Error("无效的任务 ID");
  }
  return join(getProjectPaths(workspace).outputsDir, taskId);
}

/** Create one component at a time so a project symlink cannot redirect a write. */
export function projectDirectory(workspace: string, path: string): string {
  if (
    isAbsolute(path) ||
    win32.isAbsolute(path) ||
    /[:\0]/.test(path) ||
    path.split(/[/\\]/).includes("..")
  ) {
    throw new Error("无效的项目目录");
  }
  let dir = realpathSync(workspace);
  for (const part of path.split(/[/\\]/).filter((value) => value && value !== ".")) {
    dir = join(dir, part);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory())
      throw new Error("目录越过工作区或包含符号链接");
  }
  return dir;
}

export function writeProjectFile(workspace: string, path: string, content: string | Uint8Array): void {
  const root = realpathSync(workspace);
  const parent = projectDirectory(root, dirname(path));
  const dest = resolve(root, path);
  if (
    dirname(dest) !== parent ||
    relative(root, dest).split(/[/\\]/).includes("..") ||
    (existsSync(dest) && !lstatSync(dest).isFile())
  )
    throw new Error("无效的项目文件");
  const temp = join(parent, "." + randomUUID() + ".tmp");
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    if (realpathSync(parent) !== parent) throw new Error("项目目录已改变");
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
}

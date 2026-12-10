import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

export function getAgentDir(): string { const d = process.env.PI_CODING_AGENT_DIR; return !d ? join(homedir(), ".rspi") : d === "~" || d.startsWith("~/") ? resolve(homedir(), d.slice(2)) : resolve(d); }
export function getProjectPaths(workspace: string) {
  const root = resolve(workspace), piDir = join(root, ".pi"), stateDir = join(piDir, "rspi");
  return { workspace: root, piDir, configPath: join(piDir, "rspi.json"), sessionsDir: join(piDir, "sessions"), stateDir, memoryDir: join(stateDir, "memory"), assetsDir: join(stateDir, "assets"), dbPath: join(stateDir, "index.db"), outputsDir: join(root, "outputs") };
}
export function getTaskDir(workspace: string, taskId: string): string {
  if (!taskId || taskId === "." || taskId === ".." || /[/\\\0]/.test(taskId) || /^[a-z]:/i.test(taskId)) throw new Error("无效的任务 ID");
  return join(getProjectPaths(workspace).outputsDir, taskId);
}
export const containsPath = (root: string, path: string): boolean => { const r = relative(root, path); return r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r); };
export function canonicalTarget(path: string): string {
  try { return realpathSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("目标是失效的符号链接");
    const p = dirname(path); if (p === path) throw e;
    return resolve(canonicalTarget(p), relative(p, path));
  }
}
export function projectTarget(cwd: string, path: string): string {
  const root = realpathSync(cwd), target = canonicalTarget(resolve(root, path));
  if (!containsPath(root, target)) throw new Error("路径位于工作区之外");
  return target;
}
export function projectDirectory(workspace: string, path: string): string {
  if (isAbsolute(path) || win32.isAbsolute(path) || /[:\0]/.test(path) || path.split(/[/\\]/).includes("..")) throw new Error("无效的项目目录");
  let dir = realpathSync(workspace);
  for (const part of path.split(/[/\\]/).filter((v) => v && v !== ".")) {
    dir = join(dir, part);
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) throw new Error("目录越过工作区或包含符号链接");
  }
  return dir;
}
export function writeProjectFile(workspace: string, path: string, content: string | Uint8Array): void {
  const root = realpathSync(workspace), parent = projectDirectory(root, dirname(path)), dest = resolve(root, path);
  if (dirname(dest) !== parent || !containsPath(root, dest) || (existsSync(dest) && !lstatSync(dest).isFile())) throw new Error("无效的项目文件");
  const temp = join(parent, "." + randomUUID() + ".tmp");
  try { writeFileSync(temp, content, { flag: "wx", mode: 0o600 }); if (realpathSync(parent) !== parent) throw new Error("项目目录已改变"); renameSync(temp, dest); }
  finally { rmSync(temp, { force: true }); }
}
export function resolveAssetFile(cwd: string, path: string, dataRoots: readonly string[] = []): string {
  const root = realpathSync(cwd), target = realpathSync(resolve(root, path));
  if (!containsPath(root, target) && !dataRoots.some((d) => existsSync(resolve(root, d)) && containsPath(realpathSync(resolve(root, d)), target))) throw new Error("资产路径位于允许的数据目录之外");
  if (!statSync(target).isFile()) throw new Error("资产需要普通文件");
  return target;
}
export function openAssetFd(cwd: string, path: string, dataRoots: readonly string[]): number {
  const canonical = resolveAssetFile(cwd, path, dataRoots), fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const seen = fstatSync(fd), checked = statSync(resolveAssetFile(cwd, path, dataRoots));
    if (!seen.isFile() || seen.dev !== checked.dev || seen.ino !== checked.ino) throw new Error("资产在打开期间发生变化");
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
export function childStepDir(cwd: string): string {
  const raw = process.env.RSPI_STEP_DIR; if (!raw) throw new Error("缺少子任务输出目录");
  const root = realpathSync(cwd), lex = isAbsolute(raw) && containsPath(root, raw) ? raw : resolve(root, relative(cwd, resolve(cwd, raw))), step = projectTarget(cwd, lex);
  if (step === root || step !== lex) throw new Error("无效的子任务输出目录");
  return step;
}

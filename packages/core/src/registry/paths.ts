import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export function containsPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// Resolve even the existing ancestors of a future output. A dangling symlink is
// an error, so creating a file cannot turn it into an outside-project write.
export function canonicalTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("目标是失效的符号链接");
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(canonicalTarget(parent), relative(parent, path));
  }
}

export function projectTarget(cwd: string, path: string): string {
  const root = realpathSync(cwd);
  const target = canonicalTarget(resolve(root, path));
  if (!containsPath(root, target)) throw new Error("路径位于工作区之外");
  return target;
}

export function resolveAssetFile(cwd: string, path: string, dataRoots: readonly string[] = []): string {
  const root = realpathSync(cwd);
  const target = realpathSync(resolve(root, path));
  if (
    !containsPath(root, target) &&
    !dataRoots.some(
      (dir) => existsSync(resolve(root, dir)) && containsPath(realpathSync(resolve(root, dir)), target),
    )
  ) {
    throw new Error("资产路径位于允许的数据目录之外");
  }
  if (!statSync(target).isFile()) throw new Error("资产需要普通文件");
  return target;
}

export function openAssetFd(cwd: string, path: string, dataRoots: readonly string[]): number {
  const canonical = resolveAssetFile(cwd, path, dataRoots);
  const fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const seen = fstatSync(fd);
    const checked = statSync(resolveAssetFile(cwd, path, dataRoots));
    if (!seen.isFile() || seen.dev !== checked.dev || seen.ino !== checked.ino)
      throw new Error("资产在打开期间发生变化");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function childStepDir(cwd: string): string {
  const raw = process.env.RSPI_STEP_DIR;
  if (!raw) throw new Error("缺少子任务输出目录");
  const root = realpathSync(cwd);
  const lexical =
    isAbsolute(raw) && containsPath(root, raw) ? raw : resolve(root, relative(cwd, resolve(cwd, raw)));
  const step = projectTarget(cwd, lexical);
  if (step === root || step !== lexical) throw new Error("无效的子任务输出目录");
  return step;
}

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

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { link, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import {
  hasTrustRequiringProjectResources,
  parseSessionEntries,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";
import { getProjectPaths } from "@rspi/core/paths";
import type { Project, SessionSummary } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, openAllowedFile, resolveAllowedFile } from "../files/paths.js";
import type { SessionPool, SessionTarget } from "../sessions/pool.js";
import { readJson, updateJson } from "./json-store.js";

export type StoredSession = SessionSummary & SessionTarget & { formatVersion: number };

const missingProject = () => new HTTPException(404, { message: "项目不存在" });

async function verifyRoot(project: Project) {
  const canonical = await realpath(project.rootPath).catch(fileError);
  if (canonical !== project.rootPath) throw new HTTPException(403, { message: "项目根目录已改变" });
  return project;
}

/** Pi 会话的文件名可以自定义，稳定标识以 JSONL 头部为准。 */
async function describe(project: Project, sessionFile: string, wantedId?: string, readName = true): Promise<StoredSession | undefined> {
  const { handle } = await openAllowedFile(project.rootPath, sessionFile);
  const stream = handle.createReadStream({ autoClose: false });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let header: SessionHeader | undefined;
    let name: string | undefined;
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (header && !line.includes('"session_info"')) continue;
      const [entry] = parseSessionEntries(line);
      if (!header) {
        if (entry?.type !== "session" || typeof entry.id !== "string" || !entry.id ||
            typeof entry.cwd !== "string" || !isAbsolute(entry.cwd) || (wantedId && entry.id !== wantedId)) return;
        if (entry.cwd !== project.rootPath && await realpath(entry.cwd).catch(() => null) !== project.rootPath) return;
        header = entry;
        if (!readName) break;
      } else if (entry?.type === "session_info") {
        name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
      }
    }
    if (!header) return;
    return {
      id: header.id, projectId: project.id, rootPath: project.rootPath, sessionFile, name,
      updatedAt: (await handle.stat()).mtime.toISOString(), formatVersion: header.version ?? 1,
    };
  } finally {
    lines.close();
    stream.destroy();
    await handle.close();
  }
}

export class Catalog {
  private readonly agentDir: string;
  private readonly registry: string;
  private readonly trustStore: ProjectTrustStore;
  private readonly opening = new Map<string, Set<AbortController>>();

  constructor(agentDir: string) {
    this.agentDir = agentDir;
    this.registry = join(agentDir, "projects.json");
    this.trustStore = new ProjectTrustStore(agentDir);
  }

  projectTrust(rootPath: string): { trusted: boolean; needsTrust: boolean } {
    let hasConfig = false;
    let trusted = false;
    try {
      if (realpathSync(rootPath) !== rootPath) return { trusted: false, needsTrust: false };
      hasConfig = hasTrustRequiringProjectResources(rootPath) || existsSync(getProjectPaths(rootPath).configPath);
      const stored = this.trustStore.get(rootPath);
      if (stored !== null) {
        trusted = stored;
      } else {
        const policy = SettingsManager.create(rootPath, this.agentDir, { projectTrusted: false }).getDefaultProjectTrust();
        trusted = policy === "always" || (policy === "ask" && !hasConfig);
      }
    } catch {
      // An unreadable trust store cannot authorize project resources.
    }
    return { trusted, needsTrust: hasConfig && !trusted };
  }

  withTrust(project: Project): Project & { trusted: boolean; needsTrust: boolean } {
    return { ...project, ...this.projectTrust(project.rootPath) };
  }

  setTrust(project: Project, trusted: boolean): void {
    if (realpathSync(project.rootPath) !== project.rootPath) {
      throw new HTTPException(403, { message: "项目根目录已改变" });
    }
    this.trustStore.set(project.rootPath, trusted);
  }

  projects(): Promise<Project[]> { return readJson<Project[]>(this.registry, []); }

  async project(id: string): Promise<Project> {
    const project = (await this.projects()).find(p => p.id === id);
    if (!project) throw missingProject();
    return verifyRoot(project);
  }

  async register(path: string, name?: string): Promise<Project> {
    if (!isAbsolute(path) || path.includes("\0")) throw new HTTPException(400, { message: "需要项目目录的绝对路径" });
    const rootPath = await realpath(path).catch(fileError);
    if (!(await stat(rootPath)).isDirectory()) throw new HTTPException(400, { message: "项目路径必须是目录" });
    const trimmed = name?.trim();
    const list = await updateJson<Project[]>(this.registry, [], current => {
      const existing = current.find(p => p.rootPath === rootPath);
      if (existing) {
        if (!trimmed || existing.name === trimmed) return current;
        return current.map(p => (p.rootPath === rootPath ? { ...p, name: trimmed } : p));
      }
      return [...current, { id: randomUUID(), name: trimmed || basename(rootPath) || rootPath, rootPath }];
    });
    return list.find(p => p.rootPath === rootPath)!;
  }

  async remove(id: string): Promise<Project> {
    let removed: Project | undefined;
    await updateJson<Project[]>(this.registry, [], current => {
      removed = current.find(project => project.id === id);
      if (!removed) throw missingProject();
      return current.filter(project => project.id !== id);
    });
    for (const controller of this.opening.get(id) ?? []) controller.abort(missingProject());
    return removed!;
  }

  async openSession(target: StoredSession, pool: SessionPool) {
    const controller = new AbortController();
    const id = target.projectId;
    const requests = this.opening.get(id) ?? new Set<AbortController>();
    this.opening.set(id, requests);
    requests.add(controller);
    try {
      // Session discovery may have started before the project was removed.
      await this.project(id);
      const live = await pool.open(target, controller.signal);
      controller.signal.throwIfAborted();
      return live;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw error;
    } finally {
      requests.delete(controller);
      if (!requests.size) this.opening.delete(id);
    }
  }

  async sessions(project: Project, wantedId?: string, readName = true): Promise<StoredSession[]> {
    await verifyRoot(project);
    let directory: string;
    try {
      directory = await resolveAllowedFile(project.rootPath, getProjectPaths(project.rootPath).sessionsDir);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 404) return [];
      throw error;
    }
    const sessions: StoredSession[] = [];
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      try {
        const summary = await describe(project, join(directory, file.name), wantedId, readName);
        if (summary) sessions.push(summary);
      } catch (error) {
        if (!(error instanceof HTTPException && error.status === 404)) throw error;
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async session(id: string, readName = true): Promise<StoredSession> {
    const matches: StoredSession[] = [];
    for (const project of await this.projects()) {
      try {
        matches.push(...await this.sessions(project, id, readName));
      } catch (error) {
        // 一个已卸载或搬走的工作区不应妨碍其他项目恢复会话。
        if (!(error instanceof HTTPException && (error.status === 403 || error.status === 404))) throw error;
      }
    }
    if (matches.length > 1) throw new HTTPException(409, { message: "多个会话文件使用了相同 ID" });
    if (!matches.length) throw new HTTPException(404, { message: "会话不存在" });
    return matches[0];
  }

  async createSession(project: Project, name?: string): Promise<StoredSession> {
    await verifyRoot(project);
    const directory = await ensureProjectDirectory(project.rootPath, ".pi/sessions");
    const manager = SessionManager.create(project.rootPath, directory);
    if (name) manager.appendSessionInfo(name);
    const header = manager.getHeader()!;
    const sessionFile = manager.getSessionFile()!;
    // Pi 通常延迟到首条对话才落盘。Web 新建的空会话也需要可列出、可恢复。
    const contents = [header, ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n";
    const temporary = join(directory, ".new-" + randomUUID());
    try {
      await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
      await link(temporary, sessionFile);
    } finally {
      await rm(temporary, { force: true });
    }
    return {
      id: header.id, projectId: project.id, rootPath: project.rootPath, sessionFile, name,
      updatedAt: header.timestamp, formatVersion: header.version ?? 1,
    };
  }

  async history(target: StoredSession, since?: string) {
    const { handle } = await openAllowedFile(target.rootPath, target.sessionFile);
    try {
      const records = parseSessionEntries(await handle.readFile("utf8"));
      if (records[0]?.type !== "session" || records[0].id !== target.id) {
        throw new HTTPException(409, { message: "会话文件已改变" });
      }
      const manager = SessionManager.inMemory(target.rootPath, undefined, records);
      const entries = manager.getEntries();
      const cursor = since === undefined ? -1 : entries.findIndex(entry => entry.id === since);
      if (since !== undefined && cursor < 0) throw new HTTPException(404, { message: "会话条目不存在" });
      return { entries: entries.slice(cursor + 1), leafId: manager.getLeafId() };
    } finally {
      await handle.close();
    }
  }
}

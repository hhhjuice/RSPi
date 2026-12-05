import { randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { link, lstat, open, readdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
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
import type { LiveSession, SessionPool, SessionTarget } from "../sessions/pool.js";
import { readJson, updateJson } from "./json-store.js";

export type StoredSession = SessionSummary & SessionTarget & { formatVersion: number };

interface SessionMetaMap {
  archived?: Record<string, true>;
}

const missingProject = () => new HTTPException(404, { message: "项目不存在" });
export const archivedSession = () => new HTTPException(409, { message: "对话已归档，请先取消归档" });

function insideDirectory(directory: string, target: string): boolean {
  const rel = relative(directory, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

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
  private readonly sessionMeta: string;
  private readonly trustStore: ProjectTrustStore;
  private readonly opening = new Set<{ projectId: string; sessionId: string; controller: AbortController }>();

  constructor(agentDir: string) {
    this.agentDir = agentDir;
    this.registry = join(agentDir, "projects.json");
    this.sessionMeta = join(agentDir, "session-meta.json");
    this.trustStore = new ProjectTrustStore(agentDir);
  }

  private async archivedIds(): Promise<Set<string>> {
    try {
      const meta = await readJson<SessionMetaMap>(this.sessionMeta, {});
      return new Set(Object.keys(meta?.archived ?? {}));
    } catch {
      return new Set();
    }
  }

  async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
    await updateJson<SessionMetaMap>(this.sessionMeta, {}, current => {
      const next = { ...(current?.archived ?? {}) };
      if (archived) next[sessionId] = true;
      else delete next[sessionId];
      return { archived: next };
    });
    if (!archived) return;
    // 已通过归档检查的打开请求也可能还在等待旧进程关闭。
    for (const request of this.opening) {
      if (request.sessionId === sessionId) request.controller.abort(archivedSession());
    }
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
    for (const request of this.opening) {
      if (request.projectId === id) request.controller.abort(missingProject());
    }
    return removed!;
  }

  async openSession(target: StoredSession, pool: SessionPool) {
    const controller = new AbortController();
    const request = { projectId: target.projectId, sessionId: target.id, controller };
    this.opening.add(request);
    try {
      // Session discovery may have started before the project was removed.
      await this.project(target.projectId);
      const archived = await this.archivedIds();
      if (target.archived || archived.has(target.id)) {
        throw archivedSession();
      }
      const live = await pool.open(target, controller.signal);
      controller.signal.throwIfAborted();
      return live;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw error;
    } finally {
      this.opening.delete(request);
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
    const archived = await this.archivedIds();
    const sessions: StoredSession[] = [];
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      try {
        const summary = await describe(project, join(directory, file.name), wantedId, readName);
        if (summary) sessions.push(archived.has(summary.id) ? { ...summary, archived: true } : summary);
      } catch (error) {
        if (!(error instanceof HTTPException && error.status === 404)) throw error;
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async renameSession(target: StoredSession, name: string, live?: LiveSession): Promise<StoredSession> {
    const trimmed = name.replace(/[\r\n]+/g, " ").trim();
    if (!trimmed) throw new HTTPException(400, { message: "名称不能为空" });
    if (target.archived || (await this.archivedIds()).has(target.id)) throw archivedSession();
    const canonicalRoot = await realpath(target.rootPath).catch(fileError);
    if (canonicalRoot !== target.rootPath) throw new HTTPException(403, { message: "项目根目录已改变" });
    if (live) {
      await live.setSessionName(trimmed);
      return { ...target, name: trimmed, updatedAt: new Date().toISOString() };
    }
    const sessionsDir = await resolveAllowedFile(target.rootPath, getProjectPaths(target.rootPath).sessionsDir);
    const linkInfo = await lstat(target.sessionFile).catch(fileError);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) throw new HTTPException(403, { message: "无效的会话文件" });
    const canonical = await resolveAllowedFile(target.rootPath, target.sessionFile);
    if (!insideDirectory(sessionsDir, canonical)) throw new HTTPException(403, { message: "会话文件不在允许目录内" });
    const { handle } = await openAllowedFile(target.rootPath, canonical);
    let entryLine: string;
    let originalStat: Awaited<ReturnType<typeof handle.stat>>;
    try {
      originalStat = await handle.stat();
      const records = parseSessionEntries(await handle.readFile("utf8"));
      if (records[0]?.type !== "session" || records[0].id !== target.id) {
        throw new HTTPException(409, { message: "会话文件已改变" });
      }
      const manager = SessionManager.inMemory(target.rootPath, undefined, records);
      const entryId = manager.appendSessionInfo(trimmed);
      const appended = manager.getEntries().find(entry => entry.id === entryId);
      if (!appended) throw new HTTPException(500, { message: "写入会话名称失败" });
      entryLine = JSON.stringify(appended) + "\n";
    } finally {
      await handle.close();
    }
    const writer = await open(canonical, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW).catch(fileError);
    try {
      const currentStat = await writer.stat();
      if (!currentStat.isFile() || currentStat.dev !== originalStat.dev || currentStat.ino !== originalStat.ino) {
        throw new HTTPException(409, { message: "会话文件已改变" });
      }
      if ((await this.archivedIds()).has(target.id)) throw archivedSession();
      await writer.writeFile(entryLine, "utf8");
      const updated = await writer.stat();
      return { ...target, name: trimmed, updatedAt: updated.mtime.toISOString() };
    } finally {
      await writer.close();
    }
  }

  async deleteSession(target: StoredSession): Promise<void> {
    const canonicalRoot = await realpath(target.rootPath).catch(fileError);
    if (canonicalRoot !== target.rootPath) throw new HTTPException(403, { message: "项目根目录已改变" });
    const sessionsDir = await resolveAllowedFile(target.rootPath, getProjectPaths(target.rootPath).sessionsDir);
    const linkInfo = await lstat(target.sessionFile).catch(fileError);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) throw new HTTPException(403, { message: "无效的会话文件" });
    const canonical = await resolveAllowedFile(target.rootPath, target.sessionFile);
    if (!insideDirectory(sessionsDir, canonical)) throw new HTTPException(403, { message: "会话文件不在允许目录内" });
    const { handle } = await openAllowedFile(target.rootPath, canonical);
    try {
      const records = parseSessionEntries(await handle.readFile("utf8"));
      if (records[0]?.type !== "session" || records[0].id !== target.id) {
        throw new HTTPException(409, { message: "会话文件已改变" });
      }
    } finally {
      await handle.close();
    }
    await unlink(canonical).catch(fileError);
    await this.setSessionArchived(target.id, false);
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

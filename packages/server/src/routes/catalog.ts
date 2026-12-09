import { randomUUID } from "node:crypto";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { link, lstat, open, readdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { hasTrustRequiringProjectResources, parseSessionEntries, ProjectTrustStore, SessionManager, SettingsManager, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { getProjectPaths } from "@rspi/core/paths";
import type { PermissionMode, Project, SessionSummary } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, insideDir, openAllowedFile, resolveAllowedFile } from "../files/paths.js";
import type { LiveSession, SessionPool, SessionTarget } from "../sessions/pool.js";
import { readJson, stampPaths, updateJson } from "./json-store.js";

export type StoredSession = SessionSummary & SessionTarget & { formatVersion: number; permissionMode?: PermissionMode; hasUserMessage?: boolean };
interface FileCache { ino: bigint; mtime: bigint; size: bigint; session?: StoredSession }

const missingProject = () => new HTTPException(404, { message: "项目不存在" });
export const archivedSession = () => new HTTPException(409, { message: "对话已归档，请先取消归档" });
const verifyRoot = async (rootPath: string) => { if (await realpath(rootPath).catch(fileError) !== rootPath) throw new HTTPException(403, { message: "项目根目录已改变" }); };
const statSyncKey = (p: string) => { try { const s = statSync(p); return `${s.ino}:${s.mtimeMs}:${s.size}`; } catch { return ""; } };

async function describe(project: Project, sessionFile: string): Promise<StoredSession | undefined> {
  const { handle } = await openAllowedFile(project.rootPath, sessionFile);
  const s = handle.createReadStream({ autoClose: false }), rl = createInterface({ input: s, crlfDelay: Infinity });
  try {
    let header: SessionHeader | undefined, name: string | undefined, permissionMode: PermissionMode = "default", hasUserMessage = false;
    for await (const line of rl) {
      if (!line.trim() || (header && !line.includes('"session_info"') && !line.includes('"rspi-permission"') && !line.includes('"role":"user"') && !line.includes('"role": "user"'))) continue;
      const [e] = parseSessionEntries(line);
      if (!header) {
        if (e?.type !== "session" || typeof e.id !== "string" || !e.id || typeof e.cwd !== "string" || !isAbsolute(e.cwd)) return;
        if (e.cwd !== project.rootPath && await realpath(e.cwd).catch(() => null) !== project.rootPath) return;
        header = e;
      } else if (e?.type === "session_info") name = typeof e.name === "string" ? e.name.trim() || undefined : undefined;
      else if (e?.type === "custom" && e.customType === "rspi-permission") { const m = (e.data as { mode?: unknown } | undefined)?.mode; if (m === "yolo" || m === "default") permissionMode = m; }
      else if (e?.type === "message" && e.message?.role === "user") hasUserMessage = true;
    }
    if (!header) return;
    return { id: header.id, projectId: project.id, rootPath: project.rootPath, sessionFile, name, updatedAt: (await handle.stat()).mtime.toISOString(), formatVersion: header.version ?? 1, permissionMode, hasUserMessage };
  } finally { rl.close(); s.destroy(); await handle.close(); }
}

export class Catalog {
  private readonly registry: string; private readonly sessionMeta: string; private readonly trustStore: ProjectTrustStore;
  private readonly opening = new Set<{ projectId: string; sessionId: string; controller: AbortController }>();
  private readonly dirCaches = new Map<string, { stamp: string; files: Map<string, FileCache> }>();
  private readonly fileCache = new Map<string, { stamp: string; value: unknown }>();

  constructor(private readonly agentDir: string) {
    this.registry = join(agentDir, "projects.json"); this.sessionMeta = join(agentDir, "session-meta.json"); this.trustStore = new ProjectTrustStore(agentDir);
  }

  private async cached<T>(path: string, load: () => Promise<T>): Promise<T> {
    const stamp = await stampPaths([path]), hit = this.fileCache.get(path);
    if (hit?.stamp === stamp) return hit.value as T;
    const value = await load(); this.fileCache.set(path, { stamp, value }); return value;
  }

  private archivedIds() {
    return this.cached(this.sessionMeta, async () => new Set(Object.keys((await readJson<{ archived?: Record<string, true> }>(this.sessionMeta, {}).catch(() => ({} as { archived?: Record<string, true> }))).archived ?? {})));
  }

  async setSessionArchived(sessionId: string, archived: boolean) {
    await updateJson<{ archived?: Record<string, true> }>(this.sessionMeta, {}, (cur) => {
      const next = { ...(cur?.archived ?? {}) };
      if (archived) next[sessionId] = true; else delete next[sessionId];
      return { archived: next };
    });
    this.fileCache.delete(this.sessionMeta);
    if (archived) for (const r of this.opening) if (r.sessionId === sessionId) r.controller.abort(archivedSession());
  }

  projectTrust(rootPath: string) {
    let hasConfig = false, trusted = false;
    try {
      if (realpathSync(rootPath) !== rootPath) return { trusted: false, needsTrust: false };
      hasConfig = hasTrustRequiringProjectResources(rootPath) || existsSync(getProjectPaths(rootPath).configPath);
      const stored = this.trustStore.get(rootPath);
      if (stored !== null) trusted = stored;
      else {
        const sp = join(this.agentDir, "settings.json"), stamp = statSyncKey(sp), hit = this.fileCache.get(sp);
        const policy = hit?.stamp === stamp ? (hit.value as string)
          : (() => { const v = SettingsManager.create(rootPath, this.agentDir, { projectTrusted: false }).getDefaultProjectTrust(); this.fileCache.set(sp, { stamp, value: v }); return v; })();
        trusted = policy === "always" || (policy === "ask" && !hasConfig);
      }
    } catch {}
    return { trusted, needsTrust: hasConfig && !trusted };
  }

  withTrust(project: Project) { return { ...project, ...this.projectTrust(project.rootPath) }; }
  setTrust(project: Project, trusted: boolean) { if (realpathSync(project.rootPath) !== project.rootPath) throw new HTTPException(403, { message: "项目根目录已改变" }); this.trustStore.set(project.rootPath, trusted); }
  projects() { return this.cached(this.registry, () => readJson<Project[]>(this.registry, [])); }
  async project(id: string) { const p = (await this.projects()).find((x) => x.id === id); if (!p) throw missingProject(); await verifyRoot(p.rootPath); return p; }

  async register(path: string, name?: string): Promise<Project> {
    if (!isAbsolute(path) || path.includes("\0")) throw new HTTPException(400, { message: "需要项目目录的绝对路径" });
    const rootPath = await realpath(path).catch(fileError), trimmed = name?.trim();
    if (!(await stat(rootPath)).isDirectory()) throw new HTTPException(400, { message: "项目路径必须是目录" });
    const list = await updateJson<Project[]>(this.registry, [], (cur) => {
      const ex = cur.find((p) => p.rootPath === rootPath);
      return ex ? (!trimmed || ex.name === trimmed ? cur : cur.map((p) => (p.rootPath === rootPath ? { ...p, name: trimmed } : p)))
        : [...cur, { id: randomUUID(), name: trimmed || basename(rootPath) || rootPath, rootPath }];
    });
    this.fileCache.delete(this.registry); return list.find((p) => p.rootPath === rootPath)!;
  }

  async remove(id: string): Promise<Project> {
    let removed: Project | undefined;
    await updateJson<Project[]>(this.registry, [], (cur) => { removed = cur.find((p) => p.id === id); if (!removed) throw missingProject(); return cur.filter((p) => p.id !== id); });
    this.fileCache.delete(this.registry);
    for (const r of this.opening) if (r.projectId === id) r.controller.abort(missingProject());
    return removed!;
  }

  async openSession(target: StoredSession, pool: SessionPool) {
    const controller = new AbortController(), req = { projectId: target.projectId, sessionId: target.id, controller };
    this.opening.add(req);
    try {
      await this.project(target.projectId);
      if (target.archived || (await this.archivedIds()).has(target.id)) throw archivedSession();
      const live = await pool.open(target, controller.signal);
      controller.signal.throwIfAborted(); return live;
    } catch (e) { controller.signal.throwIfAborted(); throw e; } finally { this.opening.delete(req); }
  }

  async sessions(project: Project, wantedId?: string, _readName = true): Promise<StoredSession[]> {
    await verifyRoot(project.rootPath);
    const dir = await resolveAllowedFile(project.rootPath, getProjectPaths(project.rootPath).sessionsDir).catch((e: unknown) => (e instanceof HTTPException && e.status === 404 ? undefined : Promise.reject(e)));
    if (!dir) return [];
    const [dStat, archived] = await Promise.all([stat(dir).catch(() => undefined), this.archivedIds()]);
    if (!dStat) return [];
    const dirStamp = `${dStat.ino}:${dStat.mtimeMs}`;
    let cache = this.dirCaches.get(dir);
    const names = cache?.stamp === dirStamp ? [...cache.files.keys()]
      : (await readdir(dir, { withFileTypes: true })).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => f.name);
    if (!cache) this.dirCaches.set(dir, cache = { stamp: dirStamp, files: new Map() }); else cache.stamp = dirStamp;
    const active = new Set(names), out: StoredSession[] = [];
    for (const old of cache.files.keys()) if (!active.has(old)) cache.files.delete(old);
    for (const f of names) {
      const full = join(dir, f), st = await stat(full, { bigint: true }).catch(() => undefined);
      if (!st?.isFile()) { cache.files.delete(f); continue; }
      const hit = cache.files.get(f);
      let s: StoredSession | undefined;
      if (hit && hit.ino === st.ino && hit.mtime === st.mtimeNs && hit.size === st.size) s = hit.session && (hit.session.projectId === project.id ? hit.session : { ...hit.session, projectId: project.id });
      else {
        try { s = await describe(project, full); cache.files.set(f, { ino: st.ino, mtime: st.mtimeNs, size: st.size, session: s }); }
        catch (e) { if (!(e instanceof HTTPException && e.status === 404)) throw e; cache.files.delete(f); continue; }
      }
      if (s && (!wantedId || s.id === wantedId)) out.push(archived.has(s.id) ? { ...s, archived: true } : s);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async verifyAndRead(target: StoredSession, checkDir: boolean) {
    let canonical = target.sessionFile, sessionsDir = "";
    if (checkDir) {
      await verifyRoot(target.rootPath);
      sessionsDir = await resolveAllowedFile(target.rootPath, getProjectPaths(target.rootPath).sessionsDir);
      const info = await lstat(target.sessionFile).catch(fileError);
      if (info.isSymbolicLink() || !info.isFile()) throw new HTTPException(403, { message: "无效的会话文件" });
      canonical = await resolveAllowedFile(target.rootPath, target.sessionFile);
      if (!insideDir(sessionsDir, canonical)) throw new HTTPException(403, { message: "会话文件不在允许目录内" });
    }
    const { handle } = await openAllowedFile(target.rootPath, canonical);
    try {
      const origStat = await handle.stat(), records = parseSessionEntries(await handle.readFile("utf8"));
      if (records[0]?.type !== "session" || records[0].id !== target.id) throw new HTTPException(409, { message: "会话文件已改变" });
      return { canonical, sessionsDir, origStat, records };
    } finally { await handle.close(); }
  }

  async renameSession(target: StoredSession, name: string, live?: LiveSession): Promise<StoredSession> {
    const trimmed = name.replace(/[\r\n]+/g, " ").trim();
    if (!trimmed) throw new HTTPException(400, { message: "名称不能为空" });
    if (target.archived || (await this.archivedIds()).has(target.id)) throw archivedSession();
    await verifyRoot(target.rootPath);
    if (live) { await live.setSessionName(trimmed); this.dirCaches.clear(); return { ...target, name: trimmed, updatedAt: new Date().toISOString() }; }
    const { canonical, sessionsDir, origStat, records } = await this.verifyAndRead(target, true);
    const mgr = SessionManager.inMemory(target.rootPath, undefined, records), id = mgr.appendSessionInfo(trimmed), appended = mgr.getEntries().find((e) => e.id === id);
    if (!appended) throw new HTTPException(500, { message: "写入会话名称失败" });
    const writer = await open(canonical, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW).catch(fileError);
    try {
      const cur = await writer.stat();
      if (!cur.isFile() || cur.dev !== origStat.dev || cur.ino !== origStat.ino) throw new HTTPException(409, { message: "会话文件已改变" });
      if ((await this.archivedIds()).has(target.id)) throw archivedSession();
      await writer.writeFile(JSON.stringify(appended) + "\n", "utf8"); this.dirCaches.delete(sessionsDir);
      return { ...target, name: trimmed, updatedAt: (await writer.stat()).mtime.toISOString() };
    } finally { await writer.close(); }
  }

  async deleteSession(target: StoredSession) {
    const { canonical, sessionsDir } = await this.verifyAndRead(target, true);
    await unlink(canonical).catch(fileError); this.dirCaches.delete(sessionsDir); await this.setSessionArchived(target.id, false);
  }

  async session(id: string, readName = true): Promise<StoredSession> {
    const matches: StoredSession[] = [];
    for (const p of await this.projects()) {
      try { matches.push(...await this.sessions(p, id, readName)); }
      catch (e) { if (!(e instanceof HTTPException && (e.status === 403 || e.status === 404))) throw e; }
    }
    if (matches.length > 1) throw new HTTPException(409, { message: "多个会话文件使用了相同 ID" });
    if (!matches.length) throw new HTTPException(404, { message: "会话不存在" });
    return matches[0];
  }

  async createSession(project: Project, name?: string): Promise<StoredSession> {
    await verifyRoot(project.rootPath);
    const dir = await ensureProjectDirectory(project.rootPath, ".pi/sessions"), mgr = SessionManager.create(project.rootPath, dir);
    if (name) mgr.appendSessionInfo(name);
    const header = mgr.getHeader()!, sessionFile = mgr.getSessionFile()!, tmp = join(dir, ".new-" + randomUUID());
    try { await writeFile(tmp, [header, ...mgr.getEntries()].map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600, flag: "wx" }); await link(tmp, sessionFile); this.dirCaches.delete(dir); }
    finally { await rm(tmp, { force: true }); }
    return { id: header.id, projectId: project.id, rootPath: project.rootPath, sessionFile, name, updatedAt: header.timestamp, formatVersion: header.version ?? 1 };
  }

  async history(target: StoredSession, since?: string) {
    const { records } = await this.verifyAndRead(target, false);
    const mgr = SessionManager.inMemory(target.rootPath, undefined, records), entries = mgr.getEntries(), cursor = since === undefined ? -1 : entries.findIndex((e) => e.id === since);
    if (since !== undefined && cursor < 0) throw new HTTPException(404, { message: "会话条目不存在" });
    return { entries: entries.slice(cursor + 1), leafId: mgr.getLeafId() };
  }
}

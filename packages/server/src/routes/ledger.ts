import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getProjectPaths, getTaskDir, openDatabase } from "@rspi/core";
import type { ViewOptions } from "@rspi/geo/view";
import type { Project } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { contains, fileError, openAllowedFile, resolveAllowedFile } from "../files/paths.js";
import { cachedView } from "../views/cache.js";

const MAX_DB_POOL = 16;
const optional = async <T>(op: () => Promise<T>) => {
  try { return await op(); } catch (e) { if (e instanceof HTTPException && e.status === 404) return; throw e; }
};

const taskDoc = (root: string, dir: string, name: string) => optional(async () => {
  const { handle } = await openAllowedFile(root, join(dir, name));
  try { return JSON.parse(await handle.readFile("utf8")); } finally { await handle.close(); }
});

function numbers(raw: string) {
  const f = raw.split(",").map((s) => s.trim());
  if (f.some((s) => !s || !Number.isFinite(Number(s)))) throw new HTTPException(400, { message: "无效的数字参数" });
  return f.map(Number);
}

function viewOptions(mode: "window" | "overview", q: Record<string, string>): ViewOptions {
  const maxSize = q.size === undefined ? 1024 : Number(q.size);
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 2048) throw new HTTPException(400, { message: "size 必须是 1 到 2048 之间的整数" });
  const bands = q.bands === undefined ? undefined : numbers(q.bands);
  if (bands && (![1, 3].includes(bands.length) || bands.some((b) => !Number.isInteger(b) || b < 1))) throw new HTTPException(400, { message: "bands 需要一个或三个从 1 开始的波段号" });
  if (mode === "overview") return { mode, maxSize, bands };
  const c = numbers(q.bbox ?? "");
  if (c.length !== 4 || c[0] >= c[2] || c[1] >= c[3]) throw new HTTPException(400, { message: "bbox 无效" });
  if (q.bboxCrs !== undefined && q.bboxCrs !== "pixel" && !/^EPSG:\d{4,6}$/.test(q.bboxCrs)) throw new HTTPException(400, { message: "bboxCrs 应为 pixel 或 EPSG 编码" });
  return { mode, bbox: [c[0], c[1], c[2], c[3]], bboxCrs: q.bboxCrs, maxSize, bands };
}

export function ledgerRoutes(getProject: (id: string) => Promise<Project>, dataRoots: readonly string[], shutdown?: AbortSignal): Hono {
  const dbPool = new Map<string, { db: DatabaseSync; dev: bigint; ino: bigint }>();
  const closeDb = (p: string) => { const e = dbPool.get(p); if (e) { dbPool.delete(p); try { e.db.close(); } catch {} } };
  async function queryLedger<T>(root: string, read: (db: DatabaseSync) => T): Promise<T | undefined> {
    const rawDbPath = getProjectPaths(root).dbPath;
    const path = await optional(() => resolveAllowedFile(root, rawDbPath));
    if (!path) {
      closeDb(rawDbPath);
      const canonicalRoot = await realpath(root).catch(() => undefined);
      if (canonicalRoot) closeDb(getProjectPaths(canonicalRoot).dbPath);
      return;
    }
    for (const s of ["-shm", "-wal", "-journal"]) {
      const info = await optional(() => lstat(path + s).catch(fileError));
      if (info?.isSymbolicLink()) { closeDb(path); throw new HTTPException(403, { message: "无效的账本辅助文件" }); }
    }
    const st = await optional(() => lstat(path, { bigint: true }).catch(fileError));
    if (!st) { closeDb(path); return; }
    if (st.isSymbolicLink() || !st.isFile()) { closeDb(path); throw new HTTPException(403, { message: "无效的账本文件" }); }
    let entry = dbPool.get(path);
    if (entry && (entry.dev !== st.dev || entry.ino !== st.ino)) { closeDb(path); entry = undefined; }
    if (entry) { dbPool.delete(path); dbPool.set(path, entry); }
    else {
      if (dbPool.size >= MAX_DB_POOL) { const oldest = dbPool.keys().next().value; if (oldest !== undefined) closeDb(oldest); }
      entry = { db: openDatabase(path, { readOnly: true }), dev: st.dev, ino: st.ino };
      dbPool.set(path, entry);
    }
    try {
      entry.db.exec("BEGIN");
      try { return read(entry.db); } finally { try { entry.db.exec("COMMIT"); } catch {} }
    } catch (e) { closeDb(path); throw e; }
  }
  shutdown?.addEventListener("abort", () => { for (const p of [...dbPool.keys()]) closeDb(p); }, { once: true });
  const app = new Hono().basePath("/api/projects/:pid");
  app.get("/tasks", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid")), status = c.req.query("status");
    return c.json((await queryLedger(rootPath, (db) => db.prepare(`SELECT task_id AS taskId, goal, status FROM tasks${status ? " WHERE status=?" : ""} ORDER BY rowid DESC`).all(...(status ? [status] : [])))) ?? []);
  });
  app.get("/tasks/:tid", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid")), id = c.req.param("tid");
    let dir: string;
    try { dir = getTaskDir(rootPath, id); } catch { throw new HTTPException(400, { message: "无效的任务 ID" }); }
    const row = await queryLedger(rootPath, (db) => db.prepare("SELECT goal,status,plan_json FROM tasks WHERE task_id=?").get(id));
    if (!row) throw new HTTPException(404, { message: "未找到记录" });
    const taskDir = await optional(() => resolveAllowedFile(rootPath, dir));
    const [plan, manifest] = taskDir ? await Promise.all([taskDoc(rootPath, taskDir, "plan.json"), taskDoc(rootPath, taskDir, "manifest.json")]) : [];
    return c.json({ taskId: id, goal: row.goal, status: row.status, plan: plan ?? (row.plan_json ? JSON.parse(String(row.plan_json)) : null), manifest: manifest ?? null });
  });
  for (const mode of ["overview", "window"] as const) {
    app.get("/views/" + mode, async (c) => {
      if (shutdown?.aborted) throw new HTTPException(503, { message: "视图服务正在关闭" });
      const project = await getProject(c.req.param("pid")), q = c.req.query();
      if (!q.path) throw new HTTPException(400, { message: "需要 path 参数" });
      const options = viewOptions(mode, q), canonical = await resolveAllowedFile(project.rootPath, q.path, dataRoots);
      const stored = contains(await realpath(project.rootPath).catch(fileError), canonical) ? relative(await realpath(project.rootPath), canonical) : canonical;
      const compositeHash = await queryLedger(project.rootPath, (db) => (db.prepare("SELECT composite_hash FROM assets WHERE local_path IN (?,?,?) AND composite_hash IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(q.path, canonical, stored) as { composite_hash?: string | null } | undefined)?.composite_hash ?? undefined);
      return c.json(await cachedView(project, { localPath: canonical, ...(compositeHash ? { compositeHash } : {}) }, options, dataRoots, shutdown));
    });
  }
  return app;
}

import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getProjectPaths, getTaskDir, openDatabase } from "@rspi/core";
import type { ViewOptions } from "@rspi/geo/view";
import type { GeoAsset, Project, RemoteRef } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { openAllowedFile, resolveAllowedFile } from "../files/paths.js";
import { cachedView } from "../views/cache.js";

const notFound = () => new HTTPException(404, { message: "未找到记录" });

async function optional<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof HTTPException && error.status === 404) return;
    throw error;
  }
}

async function queryLedger<T>(root: string, read: (db: DatabaseSync) => T): Promise<T | undefined> {
  const path = await optional(() => resolveAllowedFile(root, getProjectPaths(root).dbPath));
  if (!path) return;
  for (const suffix of ["-shm", "-wal", "-journal"]) {
    if ((await lstat(path + suffix).catch(e => {
      if (e.code !== "ENOENT") throw e;
    }))?.isSymbolicLink()) throw new HTTPException(403, { message: "无效的账本辅助文件" });
  }
  const db = openDatabase(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    return read(db);
  } finally { db.close(); }
}

interface AssetRow {
  asset_id: string; task_id: string | null; local_path: string | null; composite_hash: string | null;
  kind: GeoAsset["kind"]; data_role: GeoAsset["dataRole"] | null;
  spatial_json: string | null; spectral_json: string | null; produced_by_json: string | null; notes: string | null;
}
interface RefRow {
  server: string; handle: string; status: RemoteRef["status"]; staged_at: string | null;
  expires_at: string | null; download_url: string | null;
}

function listAssets(db: DatabaseSync, root: string, filters: { assetId?: string; taskId?: string; kind?: string; q?: string }) {
  const clauses: string[] = [], values: string[] = [];
  for (const [key, col] of [["assetId", "asset_id"], ["taskId", "task_id"], ["kind", "kind"]] as const) {
    if (filters[key] !== undefined) { clauses.push(col + " = ?"); values.push(filters[key]); }
  }
  if (filters.q) {
    clauses.push("instr(lower(asset_id || ' ' || coalesce(local_path,'') || ' ' || coalesce(notes,'')), lower(?)) > 0");
    values.push(filters.q);
  }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const rows = db.prepare("SELECT * FROM assets" + where + " ORDER BY rowid").all(...values) as unknown as AssetRow[];
  const files = db.prepare("SELECT realpath FROM asset_files WHERE asset_id=? ORDER BY realpath");
  const refs = db.prepare("SELECT * FROM remote_refs WHERE asset_id=? AND composite_hash=? AND handle IS NOT NULL ORDER BY server");
  return rows.map((row): GeoAsset => {
    const main = row.local_path ? resolve(root, row.local_path) : undefined;
    const companions = files.all(row.asset_id).map(file => String(file.realpath)).filter(path => resolve(root, path) !== main)
      .map(path => {
        const rel = relative(root, resolve(root, path));
        return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? path : rel;
      });
    const remoteRefs = (refs.all(row.asset_id, row.composite_hash) as unknown as RefRow[]).map(ref => [ref.server, {
      server: ref.server, handle: ref.handle, status: ref.status, stagedAt: ref.staged_at ?? undefined,
      expiresAt: ref.expires_at ?? undefined, downloadUrl: ref.download_url ?? undefined,
    } satisfies RemoteRef]);
    return {
      assetId: row.asset_id, taskId: row.task_id ?? undefined, localPath: row.local_path ?? undefined,
      kind: row.kind, dataRole: row.data_role ?? undefined, notes: row.notes ?? undefined,
      spatial: row.spatial_json ? JSON.parse(row.spatial_json) : undefined,
      spectral: row.spectral_json ? JSON.parse(row.spectral_json) : undefined,
      producedBy: row.produced_by_json ? JSON.parse(row.produced_by_json) : undefined,
      compositeHash: row.composite_hash ?? undefined, companions: companions.length ? companions : undefined,
      remoteRefs: remoteRefs.length ? Object.fromEntries(remoteRefs) : undefined,
    };
  });
}

async function getAsset(project: Project, assetId: string) {
  const asset = await queryLedger(project.rootPath, db => listAssets(db, project.rootPath, { assetId })[0]);
  if (!asset) throw notFound();
  return asset;
}

async function taskDocument(root: string, dir: string, name: string) {
  return optional(async () => {
    const { handle } = await openAllowedFile(root, join(dir, name));
    try { return JSON.parse(await handle.readFile("utf8")); }
    finally { await handle.close(); }
  });
}

function numbers(raw: string) {
  const fields = raw.split(",").map(s => s.trim());
  if (fields.some(s => !s || !Number.isFinite(Number(s)))) throw new HTTPException(400, { message: "无效的数字参数" });
  return fields.map(Number);
}

function viewOptions(mode: "window" | "overview", query: Record<string, string>): ViewOptions {
  const maxSize = query.size === undefined ? 1024 : Number(query.size);
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 2048) {
    throw new HTTPException(400, { message: "size 必须是 1 到 2048 之间的整数" });
  }
  const bands = query.bands === undefined ? undefined : numbers(query.bands);
  if (bands && (![1, 3].includes(bands.length) || bands.some(b => !Number.isInteger(b) || b < 1))) {
    throw new HTTPException(400, { message: "bands 需要一个或三个从 1 开始的波段号" });
  }
  if (mode === "overview") return { mode, maxSize, bands };
  const coords = numbers(query.bbox ?? "");
  if (coords.length !== 4 || coords[0] >= coords[2] || coords[1] >= coords[3]) throw new HTTPException(400, { message: "bbox 无效" });
  const bboxCrs = query.bboxCrs;
  if (bboxCrs !== undefined && bboxCrs !== "pixel" && !/^EPSG:\d{4,6}$/.test(bboxCrs)) {
    throw new HTTPException(400, { message: "bboxCrs 应为 pixel 或 EPSG 编码" });
  }
  return { mode, bbox: [coords[0], coords[1], coords[2], coords[3]], bboxCrs, maxSize, bands };
}

export function ledgerRoutes(getProject: (id: string) => Promise<Project>, dataRoots: readonly string[], shutdown?: AbortSignal): Hono {
  const app = new Hono().basePath("/api/projects/:pid");
  app.get("/assets", async c => {
    const { rootPath } = await getProject(c.req.param("pid"));
    const { taskId, kind, q } = c.req.query();
    return c.json(await queryLedger(rootPath, db => listAssets(db, rootPath, { taskId, kind, q })) ?? []);
  });
  app.get("/assets/:aid", async c => c.json(await getAsset(await getProject(c.req.param("pid")), c.req.param("aid"))));
  app.get("/tasks", async c => {
    const { rootPath } = await getProject(c.req.param("pid"));
    const status = c.req.query("status");
    const tasks = await queryLedger(rootPath, db => {
      const sql = "SELECT task_id AS taskId, goal, status FROM tasks" + (status ? " WHERE status=?" : "") + " ORDER BY rowid DESC";
      return db.prepare(sql).all(...(status ? [status] : []));
    });
    return c.json(tasks ?? []);
  });
  app.get("/tasks/:tid", async c => {
    const { rootPath } = await getProject(c.req.param("pid"));
    const id = c.req.param("tid");
    let dir: string;
    try { dir = getTaskDir(rootPath, id); } catch { throw new HTTPException(400, { message: "无效的任务 ID" }); }
    const row = await queryLedger(rootPath, db => db.prepare("SELECT goal,status,plan_json FROM tasks WHERE task_id=?").get(id));
    if (!row) throw notFound();
    const taskDir = await optional(() => resolveAllowedFile(rootPath, dir));
    const [plan, manifest] = taskDir ? await Promise.all([taskDocument(rootPath, taskDir, "plan.json"), taskDocument(rootPath, taskDir, "manifest.json")]) : [];
    return c.json({
      taskId: id, goal: row.goal, status: row.status,
      plan: plan ?? (row.plan_json ? JSON.parse(String(row.plan_json)) : null), manifest: manifest ?? null
    });
  });
  for (const mode of ["overview", "window"] as const) {
    app.get("/views/" + mode, async c => {
      const project = await getProject(c.req.param("pid"));
      const query = c.req.query();
      if (!query.asset) throw new HTTPException(400, { message: "需要 asset 参数" });
      const options = viewOptions(mode, query);
      const asset = await getAsset(project, query.asset);
      return c.json(await cachedView(project, asset, options, dataRoots, shutdown));
    });
  }
  return app;
}

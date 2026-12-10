import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getProjectPaths } from "../paths.js";
import { closeLedgers, openDatabase, withLedger, withTx } from "./index.js";
import { readPlan, savePlan } from "../task-store.js";

let directory: string, path: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "rspi-db-")); path = join(directory, "index.db"); });
afterEach(() => { closeLedgers(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

const LEGACY_DDL = `
  CREATE TABLE tasks (task_id TEXT PRIMARY KEY NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','approved','running','done','failed','cancelled')), plan_json TEXT);
  CREATE TABLE assets (asset_id TEXT PRIMARY KEY NOT NULL, task_id TEXT REFERENCES tasks(task_id), local_path TEXT, composite_hash TEXT, kind TEXT NOT NULL CHECK (kind IN ('raster','vector','image','table','report','other')), data_role TEXT CHECK (data_role IN ('quantitative','categorical','display_only','metadata')), spatial_json TEXT, spectral_json TEXT, produced_by_json TEXT, notes TEXT);
  CREATE TABLE asset_files (asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE, realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (asset_id, realpath));
  CREATE TABLE remote_refs (asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE, server TEXT NOT NULL, composite_hash TEXT NOT NULL, handle TEXT, status TEXT NOT NULL CHECK (status IN ('staging','ready','failed')), PRIMARY KEY (asset_id, server, composite_hash));
  CREATE TABLE hash_cache (realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (realpath, size, mtime));
  CREATE TABLE sessions_fts (session_id TEXT, entry_id TEXT, content TEXT);
  INSERT INTO tasks(task_id, goal, status) VALUES ('t1', 'legacy task', 'done');
  INSERT INTO assets(asset_id, task_id, kind) VALUES ('old', 't1', 'raster');
  INSERT INTO asset_files(asset_id, realpath, size, mtime, sha256) VALUES ('old', '/old.tif', 10, 0, 'h');
  INSERT INTO remote_refs(asset_id, server, composite_hash, handle, status) VALUES ('old', 's', 'h', 'r/1', 'ready');
  INSERT INTO hash_cache(realpath, size, mtime, sha256) VALUES ('/old.tif', 10, 0, 'h');
  INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('s1', 'e1', 'ndvi water');`;

test("opens fresh WAL v4 ledger with indexes, read-only guard, in-memory mode, and FK cascade", () => {
  const { dbPath, piDir } = getProjectPaths(directory);
  expect(() => openDatabase(dbPath, { readOnly: true })).toThrow();
  expect(existsSync(piDir)).toBe(false);

  const mem = openDatabase(":memory:");
  expect(mem.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "memory" });
  expect(mem.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  mem.close();

  const db = openDatabase(path);
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 4 });
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
    for (const name of ["assets", "asset_files", "tasks", "hash_cache", "sessions_fts", "memory_entries", "memory_history_files"])
      expect(tables).toContainEqual({ name });
    expect(tables).not.toContainEqual({ name: "remote_refs" });
    expect(tables).not.toContainEqual({ name: "transfer_usage" });
    const idxs = db.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all();
    expect(idxs).toContainEqual({ name: "idx_assets_local_path" });
    expect(idxs).toContainEqual({ name: "idx_assets_task_id" });

    const addAsset = db.prepare("INSERT INTO assets(asset_id, task_id, kind) VALUES (?, ?, 'raster')");
    const addFile = db.prepare("INSERT INTO asset_files(asset_id, realpath, size, mtime, sha256) VALUES (?, ?, 10, 0, 'h')");
    expect(() => addAsset.run("a1", "missing")).toThrow(/FOREIGN KEY/);
    expect(() => addFile.run("missing", "/x.tif")).toThrow(/FOREIGN KEY/);
    db.exec("INSERT INTO tasks(task_id, goal, status) VALUES ('t1', 'inspect', 'draft')");
    for (const id of ["a1", "a2"]) { addAsset.run(id, "t1"); addFile.run(id, `/${id}.tif`); }
    db.exec("DELETE FROM assets WHERE asset_id='a1'");
    expect(db.prepare("SELECT asset_id FROM asset_files").all()).toEqual([{ asset_id: "a2" }]);
  } finally { db.close(); }

  const ro = openDatabase(path, { readOnly: true });
  try {
    expect(ro.prepare("SELECT asset_id FROM assets").get()).toEqual({ asset_id: "a2" });
    expect(() => ro.exec("DELETE FROM assets")).toThrow(/readonly/);
  } finally { ro.close(); }
});

test("handles missing FTS5 fallback, future version rejection, uninitialized RO rejection, and migration rollback", () => {
  const orig = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (/CREATE VIRTUAL TABLE.*USING fts5/is.test(sql)) throw new Error("no such module: fts5");
    orig.call(this, sql);
  });
  const noFts = openDatabase(join(directory, "nofts.db"));
  noFts.exec("INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('s1','e1','water')");
  expect(noFts.prepare("SELECT entry_id FROM sessions_fts WHERE content LIKE '%wat%'").get()).toEqual({ entry_id: "e1" });
  noFts.close();
  vi.restoreAllMocks();

  const futurePath = join(directory, "future.db");
  const s1 = new DatabaseSync(futurePath); s1.exec("PRAGMA user_version = 100"); s1.close();
  expect(() => openDatabase(futurePath)).toThrow(/100/);
  const c1 = new DatabaseSync(futurePath);
  expect(c1.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  expect(c1.prepare("PRAGMA user_version").get()).toEqual({ user_version: 100 });
  c1.close();

  const conflictPath = join(directory, "conflict.db");
  const s2 = new DatabaseSync(conflictPath); s2.exec("CREATE TABLE sessions_fts(legacy TEXT)"); s2.close();
  expect(() => openDatabase(conflictPath)).toThrow(/already exists/);
  const c2 = new DatabaseSync(conflictPath);
  expect(c2.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([{ name: "sessions_fts" }]);
  expect(c2.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
  c2.close();

  const emptyPath = join(directory, "empty.db");
  new DatabaseSync(emptyPath).close();
  expect(() => openDatabase(emptyPath, { readOnly: true })).toThrow(/requires migration/);
});

test("8 independent Node processes concurrently initialize, reopen, and write the same ledger", async () => {
  const moduleUrl = new URL("./index.ts", import.meta.url).href;
  const worker = `const { openDatabase } = await import(process.argv[1]); const [p, id] = process.argv.slice(2);
    for (let b = 0; b < 3; b++) { const db = openDatabase(p); const ins = db.prepare("INSERT INTO assets(asset_id, kind) VALUES (?, 'raster')"); for (let i = 0; i < 20; i++) ins.run(id+'-'+b+'-'+i); db.close(); }`;
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, id) =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, moduleUrl, path, String(id)])));
  for (const r of results) if (r.status === "rejected") throw r.reason;
  const ro = openDatabase(path, { readOnly: true });
  expect(ro.prepare("SELECT COUNT(*) AS count FROM assets").get()).toEqual({ count: 480 });
  expect(ro.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  ro.close();
});

test.each([1, 2])("v%d stays readable RO and migrates atomically to v4 preserving existing records", (ver) => {
  const dbPath = join(directory, `legacy-v${ver}.db`);
  const seed = new DatabaseSync(dbPath);
  seed.exec(LEGACY_DDL);
  if (ver === 2) seed.exec("CREATE TABLE transfer_usage (task_id TEXT NOT NULL, step_id TEXT NOT NULL, bytes_up INT DEFAULT 0, bytes_down INT DEFAULT 0, PRIMARY KEY(task_id, step_id)); INSERT INTO transfer_usage VALUES ('t1','s1',100,200);");
  seed.exec(`PRAGMA user_version = ${ver}`);
  seed.close();

  const ro = openDatabase(dbPath, { readOnly: true });
  expect(ro.prepare("PRAGMA user_version").get()?.user_version).toBe(ver);
  expect(ro.prepare("SELECT asset_id FROM assets").get()?.asset_id).toBe("old");
  ro.close();

  const w = openDatabase(dbPath);
  try {
    expect(w.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    const tables = w.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
    expect(tables).not.toContainEqual({ name: "remote_refs" });
    expect(tables).not.toContainEqual({ name: "transfer_usage" });
    expect(tables).toContainEqual({ name: "memory_entries" });
    expect(tables).toContainEqual({ name: "memory_history_files" });
    expect(w.prepare("SELECT task_id, goal FROM tasks").get()).toEqual({ task_id: "t1", goal: "legacy task" });
    expect(w.prepare("SELECT asset_id, task_id FROM assets").get()).toEqual({ asset_id: "old", task_id: "t1" });
    expect(w.prepare("SELECT realpath, sha256 FROM hash_cache").get()).toEqual({ realpath: "/old.tif", sha256: "h" });
    expect(w.prepare("SELECT session_id, entry_id, content FROM sessions_fts").get()).toEqual({ session_id: "s1", entry_id: "e1", content: "ndvi water" });
    expect(w.prepare("SELECT session, entry FROM memory_entries").get()).toEqual({ session: "s1", entry: "e1" });
  } finally { w.close(); }
});

test("migrates origin/main baseline v3 ledger to v4 preserving all data, indexes, and memory tables", () => {
  const V3_ORIGIN_DDL = `
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','approved','running','done','failed','cancelled')), plan_json TEXT);
    CREATE TABLE assets (asset_id TEXT PRIMARY KEY NOT NULL, task_id TEXT REFERENCES tasks(task_id), local_path TEXT, composite_hash TEXT, kind TEXT NOT NULL CHECK (kind IN ('raster','vector','image','table','report','other')), data_role TEXT CHECK (data_role IN ('quantitative','categorical','display_only','metadata')), spatial_json TEXT, spectral_json TEXT, produced_by_json TEXT, notes TEXT);
    CREATE TABLE asset_files (asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE, realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (asset_id, realpath));
    CREATE TABLE hash_cache (realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (realpath, size, mtime));
    CREATE VIRTUAL TABLE sessions_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, content);
    INSERT INTO tasks(task_id, goal, status, plan_json) VALUES ('t-v3', 'legacy v3 goal', 'done', '{"taskId":"t-v3"}');
    INSERT INTO assets(asset_id, task_id, local_path, kind, data_role) VALUES ('a1', 't-v3', 'scene.tif', 'raster', 'quantitative');
    INSERT INTO asset_files(asset_id, realpath, size, mtime, sha256) VALUES ('a1', '/ws/scene.tif', 42, 1000, 'abc');
    INSERT INTO hash_cache(realpath, size, mtime, sha256) VALUES ('/ws/scene.tif', 42, 1000, 'abc');
    INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('sess-v3', 'ent-1', 'sentinel ndvi 洪水评估');
    PRAGMA user_version = 3;
  `;
  const v3Path = join(directory, "origin-v3.db");
  const seed = new DatabaseSync(v3Path);
  seed.exec(V3_ORIGIN_DDL);
  seed.close();

  const ro = openDatabase(v3Path, { readOnly: true });
  expect(ro.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
  ro.close();

  const upgraded = openDatabase(v3Path);
  try {
    expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    const tables = upgraded.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all();
    expect(tables).toContainEqual({ name: "memory_entries" });
    expect(tables).toContainEqual({ name: "memory_history_files" });
    const idxs = upgraded.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all();
    expect(idxs).toContainEqual({ name: "idx_assets_local_path" });
    expect(idxs).toContainEqual({ name: "idx_assets_task_id" });
    expect(upgraded.prepare("SELECT task_id, goal FROM tasks").get()).toEqual({ task_id: "t-v3", goal: "legacy v3 goal" });
    expect(upgraded.prepare("SELECT asset_id, local_path FROM assets").get()).toEqual({ asset_id: "a1", local_path: "scene.tif" });
    expect(upgraded.prepare("SELECT sha256 FROM asset_files WHERE asset_id='a1'").get()).toEqual({ sha256: "abc" });
    expect(upgraded.prepare("SELECT sha256 FROM hash_cache").get()).toEqual({ sha256: "abc" });
    expect(upgraded.prepare("SELECT session, entry, fts_row FROM memory_entries").get()).toEqual({ session: "sess-v3", entry: "ent-1", fts_row: 1 });
    expect(upgraded.prepare("SELECT session_id, entry_id FROM sessions_fts WHERE sessions_fts MATCH '\"sentinel\"'").get()).toEqual({ session_id: "sess-v3", entry_id: "ent-1" });
  } finally { upgraded.close(); }

  // Idempotent upgrade when memory tables already existed in v3
  const v3WithMem = join(directory, "origin-v3-with-mem.db");
  const seed2 = new DatabaseSync(v3WithMem);
  seed2.exec(V3_ORIGIN_DDL);
  seed2.exec("CREATE TABLE memory_entries(session TEXT NOT NULL,entry TEXT NOT NULL,fts_row INTEGER NOT NULL,PRIMARY KEY(session,entry)) WITHOUT ROWID; INSERT INTO memory_entries VALUES('sess-v3','ent-1',1); CREATE TABLE memory_history_files(path TEXT PRIMARY KEY,identity TEXT NOT NULL,bytes INTEGER NOT NULL,mtime REAL NOT NULL,offset INTEGER NOT NULL,session TEXT NOT NULL,anchor TEXT NOT NULL);");
  seed2.close();
  const up2 = openDatabase(v3WithMem);
  try {
    expect(up2.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(up2.prepare("SELECT COUNT(*) AS n FROM memory_entries").get()).toEqual({ n: 1 });
  } finally { up2.close(); }
});

test("guards nested withTx, bounds statement cache, closes db on statSync failure, and commits savePlan before side effects", () => {
  const dbPath = join(directory, "tx-guard.db");
  withTx(dbPath, (_, s) => {
    s("INSERT INTO tasks(task_id, goal, status) VALUES ('outer', 'ok', 'running')").run();
    expect(() => withTx(dbPath, () => "nested")).toThrow(/Nested ledger transaction/);
    s("INSERT INTO tasks(task_id, goal, status) VALUES ('after-nested', 'ok', 'done')").run();
  });
  withLedger(dbPath, true, (_, s) => {
    expect(s("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 2 });
    // Exceed 128 distinct SQL queries to exercise bounded statement cache eviction
    for (let i = 0; i < 140; i++) expect(s(`SELECT ${i} AS v`).get()).toEqual({ v: i });
  });

  // withLedger closes newly opened db when statSync(path) throws
  const closeSpy = vi.spyOn(DatabaseSync.prototype, "close");
  expect(() => withLedger(":memory:", false, () => {})).toThrow();
  expect(closeSpy).toHaveBeenCalled();
  vi.restoreAllMocks();

  // savePlan does not append session entries or update optimistic snapshot if COMMIT fails
  const appended: Array<{ type: string; data: unknown }> = [];
  const writer = { appendEntry: (type: string, data: unknown) => appended.push({ type, data }) };
  const ctx = { cwd: directory, sessionManager: { getBranch: () => [] } };
  const plan = savePlan(writer, ctx, { taskId: "t-commit", goal: "g1", status: "draft", inputs: [], revisions: [], steps: [] });
  expect(appended.length).toBeGreaterThan(0);
  appended.length = 0;

  const origExec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === "COMMIT") throw new Error("simulated commit failure");
    return origExec.call(this, sql);
  });
  plan.status = "approved";
  expect(() => savePlan(writer, ctx, plan)).toThrow("simulated commit failure");
  expect(appended).toEqual([]);
  vi.restoreAllMocks();

  // DB still holds old status and optimistic snapshot wasn't mutated to failed JSON
  expect(readPlan(directory, "t-commit")?.status).toBe("draft");
  expect(() => savePlan(writer, ctx, plan)).not.toThrow();
  expect(readPlan(directory, "t-commit")?.status).toBe("approved");
});

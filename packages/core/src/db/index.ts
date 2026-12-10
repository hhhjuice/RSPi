import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";

const SCHEMA_VERSION = 4, BUSY_MS = 5000, MAX_POOL = 8, MAX_STMTS = 128;
const EXTRA_DDL = "CREATE INDEX IF NOT EXISTS idx_assets_local_path ON assets(local_path);CREATE INDEX IF NOT EXISTS idx_assets_task_id ON assets(task_id);CREATE TABLE IF NOT EXISTS memory_entries(session TEXT NOT NULL,entry TEXT NOT NULL,fts_row INTEGER NOT NULL,PRIMARY KEY(session,entry)) WITHOUT ROWID;CREATE TABLE IF NOT EXISTS memory_history_files(path TEXT PRIMARY KEY,identity TEXT NOT NULL,bytes INTEGER NOT NULL,mtime REAL NOT NULL,offset INTEGER NOT NULL,session TEXT NOT NULL,anchor TEXT NOT NULL);";

const readVersion = (db: DatabaseSync) => {
  const v = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (v > SCHEMA_VERSION || v < 0) throw new Error(`Unsupported RSPi database version ${v} (supported: ${SCHEMA_VERSION})`);
  return v;
};

function enableWal(db: DatabaseSync): void {
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal") return;
  const deadline = Date.now() + BUSY_MS, sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { const m = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode; if (m !== "wal") throw new Error(`Cannot enable WAL for RSPi database (journal mode: ${m})`); return; }
    catch (e) { if (!(e instanceof Error && "errcode" in e && e.errcode === 5) || Date.now() >= deadline) throw e; Atomics.wait(sleeper, 0, 0, 10); }
  }
}

function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) throw new Error("Nested ledger transaction is not supported");
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
}

function migrate(db: DatabaseSync): void {
  tx(db, () => {
    const version = readVersion(db);
    if (version === 0) {
      db.exec(`CREATE TABLE tasks(task_id TEXT PRIMARY KEY NOT NULL,goal TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('draft','approved','running','done','failed','cancelled')),plan_json TEXT);CREATE TABLE assets(asset_id TEXT PRIMARY KEY NOT NULL,task_id TEXT REFERENCES tasks(task_id),local_path TEXT,composite_hash TEXT,kind TEXT NOT NULL CHECK(kind IN('raster','vector','image','table','report','other')),data_role TEXT CHECK(data_role IN('quantitative','categorical','display_only','metadata')),spatial_json TEXT,spectral_json TEXT,produced_by_json TEXT,notes TEXT);CREATE TABLE asset_files(asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,realpath TEXT NOT NULL,size INTEGER NOT NULL,mtime REAL NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(asset_id,realpath));CREATE TABLE hash_cache(realpath TEXT NOT NULL,size INTEGER NOT NULL,mtime REAL NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(realpath,size,mtime));${EXTRA_DDL}`);
      try { db.exec("CREATE VIRTUAL TABLE sessions_fts USING fts5(session_id UNINDEXED,entry_id UNINDEXED,content,cjk_bi,tokenize='trigram')"); }
      catch (e) { if (!(e instanceof Error && e.message === "no such module: fts5")) throw e; db.exec("CREATE TABLE sessions_fts(session_id TEXT,entry_id TEXT,content TEXT)"); }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    } else if (version < SCHEMA_VERSION) {
      if (version < 3) db.exec("DROP TABLE IF EXISTS remote_refs;DROP TABLE IF EXISTS transfer_usage;");
      if (version < 4) db.exec(`${EXTRA_DDL}INSERT OR IGNORE INTO memory_entries SELECT session_id,entry_id,rowid FROM sessions_fts;`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
  });
}

export function openDatabase(path: string, options: { readOnly?: boolean } = {}): DatabaseSync {
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!sqlite) throw new Error("当前 Node.js 未启用 node:sqlite");
  const mem = path === ":memory:"; if (!options.readOnly && !mem) mkdirSync(dirname(path), { recursive: true });
  const db = new sqlite.DatabaseSync(path, options);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const v = readVersion(db);
    if (options.readOnly) { if (v < 1) throw new Error(`RSPi database version ${v} requires migration`); }
    else { if (!mem) enableWal(db); if (v !== SCHEMA_VERSION) migrate(db); }
    return db;
  } catch (e) { db.close(); throw e; }
}

interface Slot { db: DatabaseSync; dev: number; ino: number; ro: boolean; sv: number; stmts: Map<string, StatementSync>; }
const pool = new Map<string, Slot>(); let hooked = false;
export function closeLedgers(): void { for (const s of pool.values()) try { s.db.close(); } catch { /* ignore */ } pool.clear(); }

export function withLedger<T>(path: string, readOnly: boolean, fn: (db: DatabaseSync, stmt: (sql: string) => StatementSync) => T): T {
  const st = statSync(path, { throwIfNoEntry: false }); let slot = pool.get(path);
  if (slot && (!st || slot.dev !== st.dev || slot.ino !== st.ino || (!readOnly && slot.ro))) { try { slot.db.close(); } catch { /* ignore */ } pool.delete(path); slot = undefined; }
  if (!slot) {
    if (pool.size >= MAX_POOL) { const k = pool.keys().next().value!; try { pool.get(k)?.db.close(); } catch { /* ignore */ } pool.delete(k); }
    const db = openDatabase(path, { readOnly });
    try {
      const s = statSync(path);
      slot = { db, dev: s.dev, ino: s.ino, ro: readOnly, sv: Number(db.prepare("PRAGMA schema_version").get()?.schema_version ?? 0), stmts: new Map() };
    } catch (e) { try { db.close(); } catch { /* ignore */ } throw e; }
    pool.set(path, slot); if (!hooked) { hooked = true; process.once("exit", closeLedgers); }
  }
  const sv = Number(slot.db.prepare("PRAGMA schema_version").get()?.schema_version ?? 0);
  if (sv !== slot.sv) { slot.stmts.clear(); slot.sv = sv; }
  return fn(slot.db, (sql) => {
    let cached = slot!.stmts.get(sql);
    if (!cached) {
      if (slot!.stmts.size >= MAX_STMTS) slot!.stmts.clear();
      cached = slot!.db.prepare(sql);
      slot!.stmts.set(sql, cached);
    }
    return cached;
  });
}
export const withTx = <T>(path: string, fn: (db: DatabaseSync, stmt: (sql: string) => StatementSync) => T): T => withLedger(path, false, (db, s) => tx(db, () => fn(db, s)));

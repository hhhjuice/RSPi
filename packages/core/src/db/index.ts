import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const schemaVersion = 2;
const busyTimeoutMs = 5000;

function readVersion(db: DatabaseSync): number {
  const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (version > schemaVersion || version < 0) {
    throw new Error(`Unsupported RSPi database version ${version} (supported: ${schemaVersion})`);
  }
  return version;
}

function enableWal(db: DatabaseSync): void {
  // SQLite may skip its busy handler when two fresh connections upgrade to WAL.
  const deadline = Date.now() + busyTimeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (mode !== "wal") throw new Error(`Cannot enable WAL for RSPi database (journal mode: ${mode})`);
      return;
    } catch (error) {
      if (!(error instanceof Error && "errcode" in error && error.errcode === 5) || Date.now() >= deadline) {
        throw error;
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
}

function migrate(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another process may have migrated while this connection waited for the writer.
    const version = readVersion(db);
    if (version === 0) {
      db.exec(`
        CREATE TABLE tasks (
          task_id TEXT PRIMARY KEY NOT NULL,
          goal TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('draft','approved','running','done','failed','cancelled')),
          plan_json TEXT
        );
        CREATE TABLE assets (
          asset_id TEXT PRIMARY KEY NOT NULL,
          task_id TEXT REFERENCES tasks(task_id),
          local_path TEXT,
          composite_hash TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('raster','vector','image','table','report','other')),
          data_role TEXT CHECK (data_role IN ('quantitative','categorical','display_only','metadata')),
          spatial_json TEXT,
          spectral_json TEXT,
          produced_by_json TEXT,
          notes TEXT
        );
        CREATE TABLE asset_files (
          asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
          realpath TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime REAL NOT NULL,
          sha256 TEXT NOT NULL,
          PRIMARY KEY (asset_id, realpath)
        );
        CREATE TABLE remote_refs (
          asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE,
          server TEXT NOT NULL,
          composite_hash TEXT NOT NULL,
          handle TEXT,
          status TEXT NOT NULL CHECK (status IN ('staging','ready','failed')),
          owner_pid INTEGER,
          heartbeat_at INTEGER,
          staged_at TEXT,
          expires_at TEXT,
          download_url TEXT,
          PRIMARY KEY (asset_id, server, composite_hash)
        );
        CREATE TABLE hash_cache (
          realpath TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime REAL NOT NULL,
          sha256 TEXT NOT NULL,
          PRIMARY KEY (realpath, size, mtime)
        );
      `);
      try {
        db.exec("CREATE VIRTUAL TABLE sessions_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, content)");
      } catch (error) {
        if (!(error instanceof Error && error.message === "no such module: fts5")) throw error;
        db.exec("CREATE TABLE sessions_fts (session_id TEXT, entry_id TEXT, content TEXT)");
      }
    }
    if (version < 2) {
      db.exec(`CREATE TABLE transfer_usage (
        task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        bytes_up INTEGER NOT NULL DEFAULT 0,
        bytes_down INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(task_id, step_id)
      )`);
      db.exec(`PRAGMA user_version = ${schemaVersion}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Open the project ledger. The caller owns the returned connection. */
export function openDatabase(path: string, options: { readOnly?: boolean } = {}): DatabaseSync {
  // Keep CLI commands and RPC diagnostics usable on a Node build without SQLite.
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!sqlite) throw new Error("当前 Node.js 未启用 node:sqlite");
  const memory = path === ":memory:";
  if (!options.readOnly && !memory) mkdirSync(dirname(path), { recursive: true });
  const db = new sqlite.DatabaseSync(path, options);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const version = readVersion(db);
    if (options.readOnly) {
      if (version < 1) throw new Error(`RSPi database version ${version} requires migration`);
    } else {
      if (!memory) enableWal(db);
      if (version !== schemaVersion) migrate(db);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

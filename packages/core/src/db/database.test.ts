import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getProjectPaths } from "../paths.js";
import { openDatabase } from "./index.js";

let directory: string;
let path: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "rspi-db-"));
  path = join(directory, "index.db");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

test("opens a fresh project ledger and creates its missing directories only in write mode", () => {
  const { dbPath, piDir } = getProjectPaths(directory);
  expect(() => openDatabase(dbPath, { readOnly: true })).toThrow();
  expect(existsSync(piDir)).toBe(false);
  const db = openDatabase(dbPath);
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  } finally {
    db.close();
  }
});

test("preserves SQLite's in-memory journal and initializes its schema", () => {
  const db = openDatabase(":memory:");
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "memory" });
    expect(db.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("opens a WAL ledger with v3 schema tables and excludes removed transfer tables", () => {
  const db = openDatabase(path);
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 });
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    for (const name of ["assets", "asset_files", "tasks", "hash_cache", "sessions_fts"]) {
      expect(tables).toContainEqual({ name });
    }
    expect(tables).not.toContainEqual({ name: "remote_refs" });
    expect(tables).not.toContainEqual({ name: "transfer_usage" });
    db.exec("INSERT INTO assets(asset_id, kind) VALUES ('a1', 'raster')");
  } finally {
    db.close();
  }
  const reader = openDatabase(path, { readOnly: true });
  try {
    expect(reader.prepare("SELECT asset_id FROM assets").get()).toEqual({ asset_id: "a1" });
    expect(() => reader.exec("DELETE FROM assets")).toThrow(/readonly/);
  } finally {
    reader.close();
  }
});

test("reopened ledgers reject orphan rows and cascade deletion only to the selected asset's children", () => {
  openDatabase(path).close();
  const db = openDatabase(path);
  try {
    const addAsset = db.prepare("INSERT INTO assets(asset_id, task_id, kind) VALUES (?, ?, 'raster')");
    const addFile = db.prepare(`INSERT INTO asset_files(asset_id, realpath, size, mtime, sha256)
      VALUES (?, ?, 10, 0, 'hash')`);
    expect(() => addAsset.run("a1", "missing-task")).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => addFile.run("missing-asset", "/missing.tif")).toThrow(/FOREIGN KEY constraint failed/);

    db.exec("INSERT INTO tasks(task_id, goal, status) VALUES ('t1', 'inspect', 'draft')");
    for (const id of ["a1", "a2"]) {
      addAsset.run(id, "t1");
      addFile.run(id, `/${id}.tif`);
    }
    db.exec("DELETE FROM assets WHERE asset_id = 'a1'");
    expect(db.prepare("SELECT asset_id FROM asset_files").all()).toEqual([{ asset_id: "a2" }]);
  } finally {
    db.close();
  }
});

test("keeps the session index searchable on SQLite builds without FTS5", () => {
  const original = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (/CREATE VIRTUAL TABLE.*USING fts5/is.test(sql)) throw new Error("no such module: fts5");
    original.call(this, sql);
  });
  const db = openDatabase(path);
  try {
    db.exec("INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('s1', 'e1', 'water')");
    expect(db.prepare("SELECT entry_id FROM sessions_fts WHERE content LIKE '%wat%'").get()).toEqual({ entry_id: "e1" });
  } finally {
    db.close();
  }
});

test("rejects a future database without changing its journal or version", () => {
  const seed = new DatabaseSync(path);
  seed.exec("PRAGMA user_version = 100");
  seed.close();
  expect(() => openDatabase(path)).toThrow(/100/);
  const inspect = new DatabaseSync(path);
  try {
    expect(inspect.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(inspect.prepare("PRAGMA user_version").get()).toEqual({ user_version: 100 });
  } finally {
    inspect.close();
  }
});

test("rolls back the entire migration on a conflicting table", () => {
  const seed = new DatabaseSync(path);
  seed.exec("CREATE TABLE sessions_fts(legacy TEXT)");
  seed.close();
  expect(() => openDatabase(path)).toThrow(/already exists/);
  const inspect = new DatabaseSync(path);
  try {
    expect(inspect.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: "sessions_fts" }]);
    expect(inspect.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
  } finally {
    inspect.close();
  }
});

test("independent Node processes can initialize, reopen, and write the same ledger", async () => {
  const moduleUrl = new URL("./index.ts", import.meta.url).href;
  const worker = `
    const { openDatabase } = await import(process.argv[1]);
    const [path, id] = process.argv.slice(2);
    for (let batch = 0; batch < 3; batch++) {
      const db = openDatabase(path);
      const insert = db.prepare("INSERT INTO assets(asset_id, kind) VALUES (?, 'raster')");
      for (let i = 0; i < 20; i++) insert.run(id + '-' + batch + '-' + i);
      db.close();
    }
  `;
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, id) =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, moduleUrl, path, String(id)])));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
  const reader = openDatabase(path, { readOnly: true });
  try {
    expect(reader.prepare("SELECT COUNT(*) AS count FROM assets").get()).toEqual({ count: 480 });
    expect(reader.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    reader.close();
  }
});

test.each([1, 2])("v%d 保持只读可查，首次写入时原子迁移至 v3 并保留既有资产与任务", (legacyVersion) => {
  const dbPath = join(directory, `legacy-v${legacyVersion}.db`);
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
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
      PRIMARY KEY (asset_id, server, composite_hash)
    );
    CREATE TABLE hash_cache (
      realpath TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime REAL NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (realpath, size, mtime)
    );
    CREATE TABLE sessions_fts (session_id TEXT, entry_id TEXT, content TEXT);
    INSERT INTO tasks(task_id, goal, status) VALUES ('t1', 'legacy task', 'done');
    INSERT INTO assets(asset_id, task_id, kind) VALUES ('old', 't1', 'raster');
    INSERT INTO asset_files(asset_id, realpath, size, mtime, sha256) VALUES ('old', '/old.tif', 10, 0, 'h');
    INSERT INTO remote_refs(asset_id, server, composite_hash, handle, status) VALUES ('old', 's', 'h', 'r/1', 'ready');
    INSERT INTO hash_cache(realpath, size, mtime, sha256) VALUES ('/old.tif', 10, 0, 'h');
    INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('s1', 'e1', 'ndvi water');
  `);
  if (legacyVersion === 2) {
    seed.exec(`
      CREATE TABLE transfer_usage (
        task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        bytes_up INTEGER NOT NULL DEFAULT 0,
        bytes_down INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(task_id, step_id)
      );
      INSERT INTO transfer_usage(task_id, step_id, bytes_up, bytes_down) VALUES ('t1', 's1', 100, 200);
    `);
  }
  seed.exec(`PRAGMA user_version = ${legacyVersion}`);
  seed.close();

  const reader = openDatabase(dbPath, { readOnly: true });
  try {
    expect(reader.prepare("PRAGMA user_version").get()?.user_version).toBe(legacyVersion);
    expect(reader.prepare("SELECT asset_id FROM assets").get()?.asset_id).toBe("old");
    expect(reader.prepare("SELECT task_id FROM tasks").get()?.task_id).toBe("t1");
  } finally {
    reader.close();
  }

  const writer = openDatabase(dbPath);
  try {
    expect(writer.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
    const tables = writer.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    expect(tables).not.toContainEqual({ name: "remote_refs" });
    expect(tables).not.toContainEqual({ name: "transfer_usage" });
    expect(writer.prepare("SELECT task_id, goal FROM tasks").get()).toEqual({ task_id: "t1", goal: "legacy task" });
    expect(writer.prepare("SELECT asset_id, task_id FROM assets").get()).toEqual({ asset_id: "old", task_id: "t1" });
    expect(writer.prepare("SELECT asset_id, realpath FROM asset_files").get()).toEqual({ asset_id: "old", realpath: "/old.tif" });
    expect(writer.prepare("SELECT realpath, size, mtime, sha256 FROM hash_cache").get()).toEqual({
      realpath: "/old.tif",
      size: 10,
      mtime: 0,
      sha256: "h",
    });
    expect(writer.prepare("SELECT session_id, entry_id, content FROM sessions_fts").get()).toEqual({
      session_id: "s1",
      entry_id: "e1",
      content: "ndvi water",
    });
  } finally {
    writer.close();
  }
});

test("rejects opening an uninitialized user_version=0 database in read-only mode", () => {
  const seed = new DatabaseSync(path);
  seed.close();
  expect(() => openDatabase(path, { readOnly: true })).toThrow(/requires migration/);
});

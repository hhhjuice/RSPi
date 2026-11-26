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

test("opens a WAL ledger with the ledger tables and enforces one staging row per upload", () => {
  const db = openDatabase(path);
  try {
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    for (const name of ["assets", "asset_files", "remote_refs", "tasks", "hash_cache", "sessions_fts", "transfer_usage"]) {
      expect(tables).toContainEqual({ name });
    }
    db.exec("INSERT INTO assets(asset_id, kind) VALUES ('a1', 'raster')");
    const stage = db.prepare(`INSERT INTO remote_refs(asset_id, server, composite_hash, status, owner_pid, heartbeat_at)
      VALUES ('a1', 'remote', 'hash', 'staging', ?, 123)`);
    stage.run(1);
    expect(() => stage.run(2)).toThrow(/UNIQUE/);
  } finally {
    db.close();
  }
  const reader = openDatabase(path, { readOnly: true });
  try {
    expect(reader.prepare("SELECT owner_pid FROM remote_refs").get()).toEqual({ owner_pid: 1 });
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
    const addRef = db.prepare(`INSERT INTO remote_refs(asset_id, server, composite_hash, status)
      VALUES (?, 'remote', 'hash', 'staging')`);
    expect(() => addAsset.run("a1", "missing-task")).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => addFile.run("missing-asset", "/missing.tif")).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => addRef.run("missing-asset")).toThrow(/FOREIGN KEY constraint failed/);

    db.exec("INSERT INTO tasks(task_id, goal, status) VALUES ('t1', 'inspect', 'draft')");
    for (const id of ["a1", "a2"]) {
      addAsset.run(id, "t1");
      addFile.run(id, `/${id}.tif`);
      addRef.run(id);
    }
    db.exec("DELETE FROM assets WHERE asset_id = 'a1'");
    expect(db.prepare("SELECT asset_id FROM asset_files").all()).toEqual([{ asset_id: "a2" }]);
    expect(db.prepare("SELECT asset_id FROM remote_refs").all()).toEqual([{ asset_id: "a2" }]);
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

test("v1 保持只读可查，首次写入时原子迁移并保留既有资产", () => {
  const legacy = openDatabase(path);
  legacy.exec("DROP TABLE transfer_usage; PRAGMA user_version=1; INSERT INTO assets(asset_id,kind) VALUES('old','raster')");
  legacy.close();
  const reader = openDatabase(path, { readOnly: true });
  expect(reader.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
  expect(reader.prepare("SELECT asset_id FROM assets").get()?.asset_id).toBe("old");
  reader.close();
  const writer = openDatabase(path);
  expect(writer.prepare("SELECT count(*) AS n FROM transfer_usage").get()?.n).toBe(0);
  expect(writer.prepare("SELECT asset_id FROM assets").get()?.asset_id).toBe("old");
  expect(writer.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
  writer.close();
});

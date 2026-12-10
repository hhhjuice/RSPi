import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { closeLedgers, ledgerPath, openDatabase } from "@rspi/core";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import memory from "./index.js";
import { reflectOnShutdown } from "./reflection.js";

const tmp = makeTempDirs();
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); closeLedgers(); tmp.clean(); });

test("edits headings, blocks traversal, searches project/global memory without creating orphan ~/.rspi/memory/index.db", async () => {
  const cwd = tmp.create("rspi-memory-"), agentDir = join(cwd, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const h = extensionHarness(memory, cwd);
  await h.run("memory_write", { file: "datasets.md", title: "影像", text: "旧值", source: "勘查" });
  await h.run("memory_write", { file: "datasets.md", title: "坐标", text: "UTM", source: "a1" });
  await h.run("memory_write", { file: "datasets.md", title: "影像", text: "Sentinel-2", source: "a2", mode: "replace" });
  await h.run("memory_write", { scope: "global", file: "user.md", title: "偏好", text: "WGS84", source: "user" });
  expect(existsSync(join(agentDir, "memory", "index.db"))).toBe(false);

  const out = JSON.stringify((await h.run("memory_view", { file: "datasets.md" })).content);
  expect(out).toContain("Sentinel-2"); expect(out).toContain("UTM"); expect(out).not.toContain("旧值");
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-memory", data: { path: "user.md", scope: "global" } });
  expect(JSON.stringify((await h.run("memory_search", { query: "Sentinel" })).details)).toContain("datasets.md");
  await expect(h.run("memory_write", { file: "../project.md", title: "x", text: "y", source: "user" })).rejects.toThrow();
});

test("backfills history incrementally, supports hybrid trigram+CJK bigram search, strips 9MB base64, and handles rewrites", async () => {
  const cwd = tmp.create("rspi-history-"), dir = join(cwd, ".pi/sessions"), path = join(dir, "previous.jsonl");
  const hdr = JSON.stringify({ type: "session", version: 3, id: "old-session", cwd });
  const msg = (id: string, text: string) => JSON.stringify({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
  const e1 = msg("e1", "Sentinel—observation of 洪水淹没范围"), e2 = msg("e2", "后续独立观测");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, [hdr, e1, ""].join("\n") + e2.slice(0, 25));
  writeFileSync(join(cwd, "outside.jsonl"), [hdr.replace("old-session", "ext"), msg("e0", "external-only")].join("\n"));
  symlinkSync(join(cwd, "outside.jsonl"), join(dir, "link.jsonl"));
  writeFileSync(join(dir, "legacy.jsonl"), [JSON.stringify({ type: "session", id: "v1", cwd }), JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "historical record" }] } })].join("\n") + "\n");
  writeFileSync(join(dir, "image.jsonl"), [hdr.replace("old-session", "images"), JSON.stringify({ type: "message", id: "img", message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "A".repeat(9 << 20) }, { type: "text", text: "large attachment question" }] } })].join("\n") + "\n");

  let h = extensionHarness(memory, cwd);
  const hits = async (query: string) => ((await h.run("memory_search", { query })).details as { hits: Array<{ sessionId: string; entryId: string; text: string }> }).hits;
  await h.emit("session_start", {});
  expect(await hits("Sentinel observation")).toMatchObject([{ sessionId: "old-session", entryId: "e1" }]);
  expect(await hits("洪水淹没")).toMatchObject([{ entryId: "e1" }]);
  expect(await hits("水淹")).toMatchObject([{ entryId: "e1" }]);
  expect(await hits("external-only")).toEqual([]);
  expect(await hits("large attachment")).toMatchObject([{ entryId: "img" }]);
  expect(await hits("historical record")).toMatchObject([{ sessionId: "v1", entryId: undefined }]);
  expect(await hits('OR "quoted"')).toEqual([]);

  const check = () => { const db = openDatabase(ledgerPath(cwd), { readOnly: true }); try { return db.prepare("SELECT offset,bytes FROM memory_history_files WHERE path=?").get("previous.jsonl"); } finally { db.close(); } };
  const probe = await open(path), proto = Object.getPrototypeOf(probe); await probe.close();
  const reads = vi.spyOn(proto, "read");
  try { h = extensionHarness(memory, cwd); await h.emit("session_start", {}); expect(await hits("Sentinel")).toHaveLength(1); expect(reads).not.toHaveBeenCalled(); }
  finally { reads.mockRestore(); }
  expect(check()?.offset).toBe(Buffer.byteLength(hdr + "\n" + e1 + "\n"));

  appendFileSync(path, e2.slice(25) + "\n");
  h = extensionHarness(memory, cwd); await h.emit("session_start", {});
  expect(await hits("独立")).toMatchObject([{ entryId: "e2" }]);
  expect(check()?.offset).toBe(check()?.bytes);

  writeFileSync(path, hdr + "\n" + msg("e3", "revised only") + "\n");
  h = extensionHarness(memory, cwd); await h.emit("session_start", {});
  expect(await hits("revised only")).toMatchObject([{ entryId: "e3" }]);
  expect(await hits("Sentinel")).toEqual([]);
});

test("supports non-FTS5 plain table CJK search, current-session dedupe, and optional shutdown reflection", async () => {
  const cwd = tmp.create("rspi-mem-plain-");
  const db = openDatabase(ledgerPath(cwd)); db.exec("DROP TABLE sessions_fts; CREATE TABLE sessions_fts(session_id TEXT,entry_id TEXT,content TEXT)"); db.close(); closeLedgers();
  const h = extensionHarness(memory, cwd);
  await h.emit("session_start", {});
  Object.assign(h.ctx.sessionManager, { getSessionFile: () => join(cwd, ".pi/sessions/current.jsonl") });
  h.entries.push({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "水面边界待核验", timestamp: Date.now() } });
  await h.emit("turn_end", {}); await h.emit("agent_settled", {});
  expect((await h.run("memory_search", { query: "面边" })).details).toMatchObject({ hits: [{ sessionId: "session", entryId: "m1" }] });

  // Reflection on shutdown
  const cwd2 = tmp.create("rspi-reflect-"), agentDir = join(cwd2, "agent"); mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const h2 = extensionHarness(memory, cwd2);
  const stream = vi.fn(() => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '["先核验影像的 CRS。"]' }] }) }));
  Object.assign(h2.ctx, { model: { id: "fixture", provider: "test" }, modelRegistry: { streamSimple: stream } });
  Object.assign(h2.ctx.sessionManager, { getSessionFile: () => join(cwd2, ".pi/sessions/c.jsonl") });
  const ev = (role: string, text: string) => ({ type: "message", id: role, parentId: null, timestamp: new Date().toISOString(), message: { role, stopReason: "stop", content: [{ type: "text", text }], timestamp: Date.now() } });
  h2.entries.push(ev("user", "如何核验？") as (typeof h2.entries)[number], ev("assistant", "比对坐标系。") as (typeof h2.entries)[number]);
  await h2.emit("session_shutdown", { reason: "quit" }); expect(stream).not.toHaveBeenCalled();

  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ memory: { reflectOnSessionEnd: true } }));
  for (const reason of ["reload", "fork"]) await h2.emit("session_shutdown", { reason });
  vi.stubEnv("RSPI_SUBAGENT", "1"); await h2.emit("session_shutdown", { reason: "quit" }); vi.stubEnv("RSPI_SUBAGENT", "0");
  expect(stream).not.toHaveBeenCalled();

  await h2.emit("session_shutdown", { reason: "quit" });
  expect(JSON.stringify((await h2.run("memory_view", { file: "lessons.md" })).content)).toContain("先核验影像的 CRS。");
  await h2.emit("session_shutdown", { reason: "quit" }); expect(stream).toHaveBeenCalledTimes(1);
  h2.entries.push(ev("assistant", "新证据") as (typeof h2.entries)[number]);
  stream.mockImplementationOnce(() => { throw new Error("offline"); });
  await expect(h2.emit("session_shutdown", { reason: "new" })).resolves.toBeUndefined();
});

test("upgrades legacy v3 ledger for memory_search, enforces 3s hard timeout in reflection, and serializes concurrent global writes with stale lock recovery", async () => {
  // 1. Legacy v3 ledger (without memory_entries / memory_history_files) works seamlessly with memory extension
  const v3Cwd = tmp.create("rspi-mem-v3-");
  const v3DbPath = ledgerPath(v3Cwd);
  mkdirSync(join(v3Cwd, ".pi", "rspi"), { recursive: true });
  const seed = new DatabaseSync(v3DbPath);
  seed.exec(`
    CREATE TABLE tasks (task_id TEXT PRIMARY KEY NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','approved','running','done','failed','cancelled')), plan_json TEXT);
    CREATE TABLE assets (asset_id TEXT PRIMARY KEY NOT NULL, task_id TEXT REFERENCES tasks(task_id), local_path TEXT, composite_hash TEXT, kind TEXT NOT NULL CHECK (kind IN ('raster','vector','image','table','report','other')), data_role TEXT CHECK (data_role IN ('quantitative','categorical','display_only','metadata')), spatial_json TEXT, spectral_json TEXT, produced_by_json TEXT, notes TEXT);
    CREATE TABLE asset_files (asset_id TEXT NOT NULL REFERENCES assets(asset_id) ON DELETE CASCADE, realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (asset_id, realpath));
    CREATE TABLE hash_cache (realpath TEXT NOT NULL, size INTEGER NOT NULL, mtime REAL NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (realpath, size, mtime));
    CREATE VIRTUAL TABLE sessions_fts USING fts5(session_id UNINDEXED, entry_id UNINDEXED, content);
    INSERT INTO sessions_fts(session_id, entry_id, content) VALUES ('old-v3-sess', 'e-v3', 'legacy sentinel 淹没分析');
    PRAGMA user_version = 3;
  `);
  seed.close();
  const hv3 = extensionHarness(memory, v3Cwd);
  await hv3.emit("session_start", {});
  Object.assign(hv3.ctx.sessionManager, { getSessionFile: () => join(v3Cwd, ".pi/sessions/cur.jsonl") });
  hv3.entries.push({ type: "message", id: "e-new", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "new v4 observation", timestamp: Date.now() } });
  await hv3.emit("turn_end", {});
  const oldHits = ((await hv3.run("memory_search", { query: "淹没分析" })).details as { hits: Array<{ sessionId?: string; entryId?: string }> }).hits;
  expect(oldHits).toContainEqual(expect.objectContaining({ sessionId: "old-v3-sess", entryId: "e-v3" }));
  const newHits = ((await hv3.run("memory_search", { query: "new v4 observation" })).details as { hits: Array<{ entryId?: string }> }).hits;
  expect(newHits).toContainEqual(expect.objectContaining({ entryId: "e-new" }));

  // 2. reflectOnShutdown enforces 3s hard Promise.race timeout even when SDK ignores AbortSignal
  const reflCwd = tmp.create("rspi-reflect-timeout-"), reflAgent = join(reflCwd, "agent");
  mkdirSync(reflAgent, { recursive: true });
  writeFileSync(join(reflAgent, "rspi.json"), JSON.stringify({ memory: { reflectOnSessionEnd: true } }));
  vi.stubEnv("PI_CODING_AGENT_DIR", reflAgent);
  const hrefl = extensionHarness(memory, reflCwd);
  let capturedSignal: AbortSignal | undefined;
  Object.assign(hrefl.ctx, {
    model: { id: "hang-model", provider: "test" },
    modelRegistry: {
      streamSimple: (_m: unknown, _p: unknown, opts: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return { result: () => new Promise(() => { /* intentionally never resolves even on abort */ }) };
      },
    },
  });
  Object.assign(hrefl.ctx.sessionManager, { getSessionFile: () => join(reflCwd, ".pi/sessions/c.jsonl") });
  hrefl.entries.push(
    { type: "message", id: "u1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "q", timestamp: Date.now() } },
    { type: "message", id: "a1", parentId: "u1", timestamp: new Date().toISOString(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "a" }], timestamp: Date.now() } } as (typeof hrefl.entries)[number],
  );
  vi.useFakeTimers();
  const pendingRefl = reflectOnShutdown(hrefl.ctx, "quit", () => "");
  await vi.advanceTimersByTimeAsync(3100);
  expect(await pendingRefl).toBeUndefined();
  expect(capturedSignal?.aborted).toBe(true);
  vi.useRealTimers();

  // 3. Global memory write cleans up stale lock file and prevents cross-process lost updates
  const globCwd = tmp.create("rspi-glob-lock-"), globAgent = join(globCwd, "agent"), memDir = join(globAgent, "memory");
  mkdirSync(memDir, { recursive: true });
  const staleLock = join(memDir, ".write.lock");
  writeFileSync(staleLock, "999999\n");
  const past = new Date(Date.now() - 60_000);
  utimesSync(staleLock, past, past);
  vi.stubEnv("PI_CODING_AGENT_DIR", globAgent);
  const hg = extensionHarness(memory, globCwd);
  await hg.run("memory_write", { scope: "global", file: "user.md", title: "初始", text: "recovered", source: "test" });
  expect(existsSync(staleLock)).toBe(false);
  expect(readFileSync(join(memDir, "user.md"), "utf8")).toContain("## 初始");

  const memUrl = new URL("../dist/index.js", import.meta.url).href;
  const workerScript = `
    const { default: memory } = await import(process.argv[1]);
    const [cwd, agentDir, id] = process.argv.slice(2);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const tools = new Map();
    memory({ on() {}, registerCommand() {}, registerTool(t) { tools.set(t.name, t.execute); }, appendEntry() {} });
    const ctx = { cwd, isProjectTrusted: () => false, hasUI: false, sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => id } };
    await tools.get("memory_write")("c", { scope: "global", file: "user.md", title: "条目-" + id, text: "内容-" + id, source: "p" + id }, undefined, undefined, ctx);
  `;
  const runs = await Promise.allSettled(Array.from({ length: 4 }, (_, i) =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", workerScript, memUrl, globCwd, globAgent, String(i)])));
  for (const r of runs) if (r.status === "rejected") throw r.reason;
  const finalUser = readFileSync(join(memDir, "user.md"), "utf8");
  for (let i = 0; i < 4; i++) expect(finalUser).toContain(`## 条目-${i}`);
  expect(existsSync(staleLock)).toBe(false);
  expect(existsSync(join(memDir, "index.db"))).toBe(false);
}, 15_000);

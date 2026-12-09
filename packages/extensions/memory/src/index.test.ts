import { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { closeLedgers, ledgerPath, openDatabase } from "@rspi/core";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import memory from "./index.js";

const tmp = makeTempDirs();
afterEach(() => { vi.unstubAllEnvs(); tmp.clean(); });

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

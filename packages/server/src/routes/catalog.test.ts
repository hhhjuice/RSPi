import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Catalog } from "./catalog.js";

let dir: string, root: string, catalog: Catalog;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-catalog-")));
  root = join(dir, "project"); await mkdir(root); catalog = new Catalog(join(dir, "agent"));
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("并发登记保留全部项目，重复目录和重启后均使用原 ID", async () => {
  const roots = await Promise.all([1, 2, 3].map(async (n) => { const p = join(dir, String(n)); await mkdir(p); return p; }));
  const created = await Promise.all(roots.map((p) => catalog.register(p)));
  const restarted = new Catalog(join(dir, "agent"));
  expect(await restarted.projects()).toHaveLength(3);
  expect((await restarted.register(roots[0])).id).toBe(created[0].id);
  await restarted.remove(created[1].id);
  expect(await restarted.projects()).toHaveLength(2);
});

test("空会话立即落盘，重启可发现 Pi 会话，支持历史游标与越界/符号链接隔离", async () => {
  const project = await catalog.register(root, "测试"), session = await catalog.createSession(project, "新会话");
  const resumed = await new Catalog(join(dir, "agent")).session(session.id);
  expect(resumed).toMatchObject({ id: session.id, rootPath: root, name: "新会话" });
  const lines = (await readFile(resumed.sessionFile, "utf8")).trim().split("\n");
  expect(JSON.parse(lines[0])).toMatchObject({ type: "session", id: session.id, cwd: root });
  const metaId = JSON.parse(lines[1]).id;
  expect(await catalog.history(resumed, metaId)).toEqual({ entries: [], leafId: metaId });
  await expect(catalog.history(resumed, "missing")).rejects.toMatchObject({ status: 404 });

  const folder = join(root, ".pi/sessions"), data = JSON.stringify({ type: "session", version: 3, id: "legacy", cwd: root, timestamp: "2024-01-01T00:00:00Z" }) + "\n";
  await writeFile(join(folder, "arbitrary.jsonl"), data);
  await writeFile(join(dir, "outside.jsonl"), data.replace("legacy", "outside"));
  await symlink(join(dir, "outside.jsonl"), join(folder, "linked.jsonl"));
  expect((await catalog.sessions(project)).map((s) => s.id)).toContain("legacy");
  await expect(catalog.session("outside")).rejects.toMatchObject({ status: 404 });
  await rm(root, { recursive: true }); await symlink(dir, root);
  await expect(catalog.project(project.id)).rejects.toMatchObject({ status: 403 });
});

test("支持冷会话重命名、归档持久化与永久删除，且不破坏 Pi JSONL", async () => {
  const project = await catalog.register(root, "测试"), session = await catalog.createSession(project, "初版名称");
  expect((await catalog.renameSession(session, "水体监测主线")).name).toBe("水体监测主线");
  const reloaded = await new Catalog(join(dir, "agent")).session(session.id);
  expect(reloaded.name).toBe("水体监测主线");

  await catalog.setSessionArchived(session.id, true);
  const archived = await new Catalog(join(dir, "agent")).sessions(project);
  expect(archived[0]).toMatchObject({ id: session.id, name: "水体监测主线", archived: true });
  const snap = await readFile(session.sessionFile, "utf8");
  await expect(catalog.renameSession(archived[0], "非法改名")).rejects.toMatchObject({ status: 409 });
  expect(await readFile(session.sessionFile, "utf8")).toBe(snap);

  await catalog.setSessionArchived(session.id, false);
  expect((await catalog.sessions(project))[0].archived).toBeUndefined();
  await catalog.setSessionArchived(session.id, true);
  await catalog.deleteSession(reloaded);
  expect(await catalog.sessions(project)).toEqual([]);
  await expect(catalog.session(session.id)).rejects.toMatchObject({ status: 404 });
});

test("Catalog.sessions() 并发冷读不返回空列表且同 tick 新增文件立即可见", async () => {
  const project = await catalog.register(root, "并发测试");
  const s1 = await catalog.createSession(project, "会话1");
  const s2 = await catalog.createSession(project, "会话2");
  const fresh = new Catalog(join(dir, "agent"));
  const [lists, found] = await Promise.all([
    Promise.all(Array.from({ length: 12 }, () => fresh.sessions(project))),
    Promise.all([fresh.session(s1.id), fresh.session(s2.id)]),
  ]);
  for (const list of lists) expect(list.map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort());
  expect(found.map((s) => s.id)).toEqual([s1.id, s2.id]);

  // Write a brand-new .jsonl immediately without waiting for directory mtime tick
  const extra = join(root, ".pi/sessions", "extra.jsonl");
  await writeFile(extra, JSON.stringify({ type: "session", version: 3, id: "same-tick", cwd: root, timestamp: "2026-01-01T00:00:00Z" }) + "\n");
  expect((await fresh.sessions(project)).map((s) => s.id)).toContain("same-tick");
});

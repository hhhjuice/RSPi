import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Catalog } from "./catalog.js";

let dir: string;
let root: string;
let catalog: Catalog;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-catalog-")));
  root = join(dir, "project");
  await mkdir(root);
  catalog = new Catalog(join(dir, "agent"));
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("并发登记保留全部项目，重复目录和重启后均使用原 ID", async () => {
  const roots = await Promise.all([1, 2, 3].map(async n => {
    const path = join(dir, String(n));
    await mkdir(path);
    return path;
  }));
  const created = await Promise.all(roots.map(path => catalog.register(path)));
  const restarted = new Catalog(join(dir, "agent"));
  expect(await restarted.projects()).toHaveLength(3);
  expect((await restarted.register(roots[0])).id).toBe(created[0].id);
  await restarted.remove(created[1].id);
  expect(await restarted.projects()).toHaveLength(2);
});

test("空会话立即落盘，重启可发现 Pi 会话，支持历史游标", async () => {
  const project = await catalog.register(root, "测试");
  const session = await catalog.createSession(project, "新会话");
  const resumed = await new Catalog(join(dir, "agent")).session(session.id);
  expect(resumed).toMatchObject({ id: session.id, rootPath: root, name: "新会话" });
  const lines = (await readFile(resumed.sessionFile, "utf8")).trim().split("\n");
  expect(JSON.parse(lines[0])).toMatchObject({ type: "session", id: session.id, cwd: root });
  const metadataId = JSON.parse(lines[1]).id;
  expect(await catalog.history(resumed, metadataId)).toEqual({ entries: [], leafId: metadataId });
  await expect(catalog.history(resumed, "missing")).rejects.toMatchObject({ status: 404 });
});

test("现有 Pi 会话按头部 ID 发现，跳过越界会话文件和被替换的项目目录", async () => {
  const project = await catalog.register(root);
  const folder = join(root, ".pi/sessions");
  await mkdir(folder, { recursive: true });
  const data = JSON.stringify({ type: "session", version: 3, id: "legacy", cwd: root, timestamp: "2024-01-01T00:00:00Z" }) + "\n";
  await writeFile(join(folder, "arbitrary.jsonl"), data);
  await writeFile(join(dir, "outside.jsonl"), data.replace("legacy", "outside"));
  await symlink(join(dir, "outside.jsonl"), join(folder, "linked.jsonl"));
  expect((await catalog.sessions(project)).map(s => s.id)).toEqual(["legacy"]);
  await expect(catalog.session("outside")).rejects.toMatchObject({ status: 404 });
  await rm(root, { recursive: true });
  await symlink(dir, root);
  await expect(catalog.project(project.id)).rejects.toMatchObject({ status: 403 });
});

test("支持冷会话重命名、归档持久化与永久删除，且不破坏 Pi JSONL", async () => {
  const project = await catalog.register(root, "测试");
  const session = await catalog.createSession(project, "初版名称");

  const renamed = await catalog.renameSession(session, "水体监测主线");
  expect(renamed.name).toBe("水体监测主线");
  const reloaded = await new Catalog(join(dir, "agent")).session(session.id);
  expect(reloaded.name).toBe("水体监测主线");

  await catalog.setSessionArchived(session.id, true);
  const archivedList = await new Catalog(join(dir, "agent")).sessions(project);
  expect(archivedList[0]).toMatchObject({ id: session.id, name: "水体监测主线", archived: true });
  const beforeRename = await readFile(session.sessionFile, "utf8");
  await expect(catalog.renameSession(archivedList[0], "非法改名")).rejects.toMatchObject({ status: 409 });
  expect(await readFile(session.sessionFile, "utf8")).toBe(beforeRename);

  await catalog.setSessionArchived(session.id, false);
  const restoredList = await catalog.sessions(project);
  expect(restoredList[0].archived).toBeUndefined();

  await catalog.setSessionArchived(session.id, true);
  await catalog.deleteSession(reloaded);
  expect(await catalog.sessions(project)).toEqual([]);
  await expect(catalog.session(session.id)).rejects.toMatchObject({ status: 404 });
});

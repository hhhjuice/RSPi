import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, getProjectPaths } from "@rspi/core";
import { Hono } from "hono";
import { fileRoutes } from "../files/routes.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ledgerRoutes } from "./ledger.js";

let root: string;
const getProject = async (id: string) => ({ id, name: "test", rootPath: root });
const app = new Hono().route("/", ledgerRoutes(getProject, [])).route("/", fileRoutes(getProject, []));
const request = (path: string) => app.request("/api/projects/p/" + path);
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "rspi-ledger-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("keeps fresh project queries read-only and removes /assets routes", async () => {
  const result = await request("tasks");
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual([]);
  expect((await request("assets")).status).toBe(404);
  expect((await request("assets/a1")).status).toBe(404);
  await expect(access(join(root, ".pi"))).rejects.toThrow();
});

it("queries active WAL rows, filters task lists and returns task files", async () => {
  const db = openDatabase(getProjectPaths(root).dbPath);
  try {
    db.exec(`
      INSERT INTO tasks VALUES ('t1','goal','done','{"taskId":"t1"}'),('t2','later','draft',NULL);
    `);
    await mkdir(join(root, "outputs/t1"), { recursive: true });
    await writeFile(join(root, "outputs/t1/manifest.json"), '{"name":"manifest"}');
    expect(await (await request("tasks?status=done")).json()).toEqual([{ taskId: "t1", goal: "goal", status: "done" }]);
    expect(await (await request("tasks/t1")).json()).toMatchObject({ plan: { taskId: "t1" }, manifest: { name: "manifest" } });
    await writeFile(join(root, "outputs/t1/plan.json"), '{"taskId":"t1","goal":"on disk"}');
    expect(await (await request("tasks/t1")).json()).toMatchObject({ plan: { goal: "on disk" } });
  } finally { db.close(); }
});

it("rejects task documents outside the project", async () => {
  const db = openDatabase(getProjectPaths(root).dbPath);
  db.exec("INSERT INTO tasks VALUES ('t','t','done',NULL)");
  db.close();
  await mkdir(join(root, "outputs"));
  await symlink(tmpdir(), join(root, "outputs/t"));
  expect((await request("tasks/t")).status).toBe(403);
});

// A 2 x 1 uncompressed little-endian, grayscale TIFF with one strip.
function tinyTiff(secondPixel = 250) {
  const tags = [[256, 3, 2], [257, 3, 1], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 122], [277, 3, 1], [278, 4, 1], [279, 4, 2]];
  const bytes = Buffer.alloc(124);
  bytes.write("II"); bytes.writeUInt16LE(42, 2); bytes.writeUInt32LE(8, 4); bytes.writeUInt16LE(tags.length, 8);
  tags.forEach(([id, type, value], i) => {
    const start = 10 + 12 * i;
    bytes.writeUInt16LE(id, start); bytes.writeUInt16LE(type, start + 2);
    bytes.writeUInt32LE(1, start + 4); bytes.writeUInt32LE(value, start + 8);
  });
  bytes[123] = secondPixel;
  return bytes;
}

it("does not start another raster worker during backend shutdown", async () => {
  await writeFile(join(root, "local.tif"), tinyTiff());
  let projectLookups = 0;
  const countedGetProject = async (id: string) => {
    projectLookups++;
    return getProject(id);
  };
  const shutdownApp = ledgerRoutes(countedGetProject, [], AbortSignal.abort());
  expect((await shutdownApp.request("/api/projects/p/views/overview?path=local.tif")).status).toBe(503);
  expect((await shutdownApp.request("/api/projects/p/views/window")).status).toBe(503);
  expect(projectLookups).toBe(0);
});

it("renders by path without ledger, coalesces identical requests, invalidates cache on file change, and reuses ledger compositeHash", async () => {
  await writeFile(join(root, "in.tif"), tinyTiff(250));
  const path = "views/window?path=in.tif&bbox=1,0,2,1&size=1";
  const responses = await Promise.all([request(path), request(path)]);
  for (const response of responses) expect(response.status).toBe(200);
  const [first, second] = await Promise.all(responses.map((r) => r.json() as Promise<{ url: string }>));
  expect(first).toEqual(second);
  expect(first).toMatchObject({ width: 1, height: 1, bbox: [1, 0, 2, 1], crs: null });
  expect(first.url).toMatch(/^\/api\/files\/p\/\.pi\/rspi\/views-cache\/[0-9a-f]{64}\.png$/);
  const png = await app.request(first.url);
  expect(png.status).toBe(200);
  expect(png.headers.get("content-type")).toBe("image/png");
  const image = Buffer.from(await png.arrayBuffer());
  expect(image.subarray(1, 4).toString()).toBe("PNG");
  expect(await readdir(join(root, ".pi/rspi/views-cache"))).toHaveLength(2);
  expect((await request("views/window?path=in.tif&bbox=bad")).status).toBe(400);
  expect((await request("views/window?path=in.tif&bbox=99,99,100,100")).status).toBe(422);
  expect((await request("views/overview?path=missing.tif")).status).toBe(404);

  // views/overview 成功路径与参数边界校验（移除 ?asset=）
  const overview = await request("views/overview?path=in.tif&size=1&bands=1");
  expect(overview.status).toBe(200);
  const overviewNoLedger = await overview.json() as { url: string; width: number; height: number };
  expect(overviewNoLedger).toMatchObject({ width: 1, height: 1 });
  for (const badQuery of [
    "views/overview",
    "views/overview?asset=a1",
    "views/window?asset=a1&bbox=0,0,1,1",
    "views/overview?path=in.tif&size=0",
    "views/overview?path=in.tif&size=2049",
    "views/overview?path=in.tif&bands=1,2",
    "views/window?path=in.tif&bbox=2,0,1,1",
    "views/window?path=in.tif&bbox=0,0,1,1&bboxCrs=BAD",
  ]) {
    expect((await request(badQuery)).status, badQuery).toBe(400);
  }

  // 文件内容与修改时间变化后缓存失效并生成新键
  await writeFile(join(root, "in.tif"), tinyTiff(40));
  const bumped = new Date(Date.now() + 10_000);
  await utimes(join(root, "in.tif"), bumped, bumped);
  const afterModifyRes = await request(path);
  expect(afterModifyRes.status).toBe(200);
  const afterModify = await afterModifyRes.json() as { url: string };
  expect(afterModify.url).not.toBe(first.url);
  expect((await app.request(afterModify.url)).status).toBe(200);

  // 账本命中 local_path 时复用 composite_hash 参与缓存键
  const beforeLedgerOverview = await (await request("views/overview?path=in.tif&size=1&bands=1")).json() as { url: string };
  const db = openDatabase(getProjectPaths(root).dbPath);
  try {
    db.prepare("INSERT INTO assets(asset_id, kind, local_path, composite_hash) VALUES (?,?,?,?)")
      .run("a1", "raster", "in.tif", "ledger-composite-hash-1");
  } finally { db.close(); }
  const withLedgerOverview = await (await request("views/overview?path=in.tif&size=1&bands=1")).json() as { url: string };
  expect(withLedgerOverview.url).not.toBe(beforeLedgerOverview.url);
  expect((await app.request(withLedgerOverview.url)).status).toBe(200);
});

it("enforces path traversal, dataRoots boundaries, and symlink protection on /views", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "rspi-ledger-dataroot-"));
  const outside = await mkdtemp(join(tmpdir(), "rspi-ledger-outside-"));
  try {
    const allowedFile = join(dataRoot, "allowed.tif");
    const secretFile = join(outside, "secret.tif");
    await writeFile(allowedFile, tinyTiff());
    await writeFile(secretFile, tinyTiff());
    await symlink(secretFile, join(root, "escape.tif"));

    const boundedApp = new Hono()
      .route("/", ledgerRoutes(getProject, [dataRoot]))
      .route("/", fileRoutes(getProject, [dataRoot]));

    const okOverview = await boundedApp.request(
      `/api/projects/p/views/overview?path=${encodeURIComponent(allowedFile)}&size=2`,
    );
    expect(okOverview.status).toBe(200);
    expect(await okOverview.json()).toMatchObject({ width: 2, height: 1 });

    const okWindow = await boundedApp.request(
      `/api/projects/p/views/window?path=${encodeURIComponent(allowedFile)}&bbox=0,0,2,1&size=2`,
    );
    expect(okWindow.status).toBe(200);
    expect(await okWindow.json()).toMatchObject({ width: 2, height: 1 });

    // 路径穿越返回 400
    expect((await boundedApp.request("/api/projects/p/views/overview?path=../secret.tif")).status).toBe(400);
    expect((await boundedApp.request("/api/projects/p/views/window?path=sub/../../secret.tif&bbox=0,0,2,1")).status).toBe(400);

    // dataRoots 外的绝对路径返回 403
    expect(
      (await boundedApp.request(`/api/projects/p/views/overview?path=${encodeURIComponent(secretFile)}`)).status,
    ).toBe(403);
    expect(
      (await boundedApp.request(`/api/projects/p/views/window?path=${encodeURIComponent(secretFile)}&bbox=0,0,2,1`)).status,
    ).toBe(403);

    // 指向外部的符号链接返回 403
    expect((await boundedApp.request("/api/projects/p/views/overview?path=escape.tif")).status).toBe(403);
    expect((await boundedApp.request("/api/projects/p/views/window?path=escape.tif&bbox=0,0,2,1")).status).toBe(403);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

it("recovers from corrupted disk view cache, rejects symlinked cache entries, and blocks symlinked ledger sidecars", async () => {
  const db = openDatabase(getProjectPaths(root).dbPath);
  db.exec("INSERT INTO tasks VALUES ('t1','goal','done',NULL)");
  db.close();
  await writeFile(join(root, "in.tif"), tinyTiff());

  // 首次渲染写入磁盘缓存
  const firstRes = await request("views/window?path=in.tif&bbox=0,0,2,1&size=2");
  expect(firstRes.status).toBe(200);
  const firstMeta = await firstRes.json() as { url: string; width: number };
  const key = firstMeta.url.split("/").at(-1)!.replace(/\.png$/, "");
  const cacheDir = join(root, ".pi/rspi/views-cache");
  const jsonFile = join(cacheDir, `${key}.json`);
  const pngFile = join(cacheDir, `${key}.png`);
  const originalPng = await readFile(pngFile);

  // 有效磁盘缓存命中（即使重复请求也返回一致元信息）
  const cachedRes = await request("views/window?path=in.tif&bbox=0,0,2,1&size=2");
  expect(cachedRes.status).toBe(200);
  expect(await cachedRes.json()).toEqual(firstMeta);

  // 损坏 .json 与坏魔数 .png 均被安全忽略并重算覆盖
  await writeFile(jsonFile, "{corrupt");
  const afterBadJson = await request("views/window?path=in.tif&bbox=0,0,2,1&size=2");
  expect(afterBadJson.status).toBe(200);
  expect(JSON.parse(await readFile(jsonFile, "utf8"))).toMatchObject({ width: 2, height: 1 });

  await writeFile(pngFile, "NOTPNG00");
  const afterBadPng = await request("views/window?path=in.tif&bbox=0,0,2,1&size=2");
  expect(afterBadPng.status).toBe(200);
  expect(await readFile(pngFile)).toEqual(originalPng);

  // 缓存条目被替换为外部符号链接 -> 403
  const outsideJson = join(tmpdir(), `outside-${Date.now()}.json`);
  await writeFile(outsideJson, "{}");
  try {
    await rm(jsonFile);
    await symlink(outsideJson, jsonFile);
    expect((await request("views/window?path=in.tif&bbox=0,0,2,1&size=2")).status).toBe(403);
  } finally {
    await rm(outsideJson, { force: true });
  }

  // queryLedger 拒绝 -wal / -shm / -journal 符号链接 -> 403
  const outsideSidecar = join(tmpdir(), `sidecar-${Date.now()}`);
  await writeFile(outsideSidecar, "bad");
  try {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const target = getProjectPaths(root).dbPath + suffix;
      await rm(target, { force: true });
      await symlink(outsideSidecar, target);
      expect((await request("tasks")).status, suffix).toBe(403);
      await rm(target, { force: true });
    }
  } finally {
    await rm(outsideSidecar, { force: true });
  }
});

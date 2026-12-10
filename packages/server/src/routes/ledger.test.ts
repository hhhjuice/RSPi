import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectPaths, openDatabase } from "@rspi/core";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fileRoutes } from "../files/routes.js";
import { ledgerRoutes } from "./ledger.js";

let root: string;
const getProject = async (id: string) => ({ id, name: "test", rootPath: root });
const app = new Hono().route("/", ledgerRoutes(getProject, [])).route("/", fileRoutes(getProject, []));
const req = (path: string) => app.request("/api/projects/p/" + path);
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "rspi-ledger-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function tinyTiff(px = 250) {
  const tags = [[256, 3, 2], [257, 3, 1], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 122], [277, 3, 1], [278, 4, 1], [279, 4, 2]];
  const b = Buffer.alloc(124); b.write("II"); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4); b.writeUInt16LE(tags.length, 8);
  tags.forEach(([id, t, v], i) => { const s = 10 + 12 * i; b.writeUInt16LE(id, s); b.writeUInt16LE(t, s + 2); b.writeUInt32LE(1, s + 4); b.writeUInt32LE(v, s + 8); });
  b[123] = px; return b;
}

it("keeps fresh queries read-only, removes /assets, reads WAL tasks, and blocks escaped task docs", async () => {
  expect((await req("tasks")).status).toBe(200);
  expect(await (await req("tasks")).json()).toEqual([]);
  expect((await req("assets")).status).toBe(404);
  expect((await req("assets/a1")).status).toBe(404);
  await expect(access(join(root, ".pi"))).rejects.toThrow();

  const db = openDatabase(getProjectPaths(root).dbPath);
  try {
    db.exec(`INSERT INTO tasks VALUES ('t1','goal','done','{"taskId":"t1"}'),('t2','later','draft',NULL),('t','t','done',NULL);`);
    await mkdir(join(root, "outputs/t1"), { recursive: true });
    await writeFile(join(root, "outputs/t1/manifest.json"), '{"name":"manifest"}');
    expect(await (await req("tasks?status=done")).json()).toContainEqual({ taskId: "t1", goal: "goal", status: "done" });
    expect(await (await req("tasks/t1")).json()).toMatchObject({ plan: { taskId: "t1" }, manifest: { name: "manifest" } });
    await writeFile(join(root, "outputs/t1/plan.json"), '{"taskId":"t1","goal":"on disk"}');
    expect(await (await req("tasks/t1")).json()).toMatchObject({ plan: { goal: "on disk" } });
    await symlink(tmpdir(), join(root, "outputs/t"));
    expect((await req("tasks/t")).status).toBe(403);
  } finally { db.close(); }
});

it("blocks views during shutdown, renders/coalesces by path with ETag+304, invalidates on edit, and reuses compositeHash", async () => {
  await writeFile(join(root, "in.tif"), tinyTiff(250));
  let lookups = 0;
  const shut = ledgerRoutes(async (id) => { lookups++; return getProject(id); }, [], AbortSignal.abort());
  expect((await shut.request("/api/projects/p/views/overview?path=in.tif")).status).toBe(503);
  expect((await shut.request("/api/projects/p/views/window")).status).toBe(503);
  expect(lookups).toBe(0);

  const q = "views/window?path=in.tif&bbox=1,0,2,1&size=1";
  const [r1, r2] = await Promise.all([req(q), req(q)]);
  expect([r1.status, r2.status]).toEqual([200, 200]);
  const [first, second] = await Promise.all([r1.json(), r2.json()]) as [{ url: string }, { url: string }];
  expect(first).toEqual(second);
  expect(first).toMatchObject({ width: 1, height: 1, bbox: [1, 0, 2, 1], crs: null });
  expect(first.url).toMatch(/^\/api\/files\/p\/\.pi\/rspi\/views-cache\/[0-9a-f]{64}\.png$/);

  const png = await app.request(first.url);
  expect(png.status).toBe(200);
  expect(png.headers.get("content-type")).toBe("image/png");
  expect(png.headers.get("cache-control")).toContain("immutable");
  const etag = png.headers.get("etag")!;
  expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
  expect((await app.request(first.url, { headers: { "if-none-match": etag } })).status).toBe(304);
  expect(Buffer.from(await png.arrayBuffer()).subarray(1, 4).toString()).toBe("PNG");
  expect(await readdir(join(root, ".pi/rspi/views-cache"))).toHaveLength(2);

  expect((await req("views/window?path=in.tif&bbox=bad")).status).toBe(400);
  expect((await req("views/window?path=in.tif&bbox=99,99,100,100")).status).toBe(422);
  expect((await req("views/overview?path=missing.tif")).status).toBe(404);
  expect(await (await req("views/overview?path=in.tif&size=1&bands=1")).json()).toMatchObject({ width: 1, height: 1 });
  for (const bad of ["views/overview", "views/overview?asset=a1", "views/window?asset=a1&bbox=0,0,1,1", "views/overview?path=in.tif&size=0", "views/overview?path=in.tif&size=2049", "views/overview?path=in.tif&bands=1,2", "views/window?path=in.tif&bbox=2,0,1,1", "views/window?path=in.tif&bbox=0,0,1,1&bboxCrs=BAD"]) {
    expect((await req(bad)).status, bad).toBe(400);
  }

  await writeFile(join(root, "in.tif"), tinyTiff(40));
  const bumped = new Date(Date.now() + 10_000); await utimes(join(root, "in.tif"), bumped, bumped);
  const after = await (await req(q)).json() as { url: string };
  expect(after.url).not.toBe(first.url);

  const beforeLedger = await (await req("views/overview?path=in.tif&size=1&bands=1")).json() as { url: string };
  const db = openDatabase(getProjectPaths(root).dbPath);
  try { db.prepare("INSERT INTO assets(asset_id, kind, local_path, composite_hash) VALUES (?,?,?,?)").run("a1", "raster", "in.tif", "ledger-hash-1"); } finally { db.close(); }
  const withLedger = await (await req("views/overview?path=in.tif&size=1&bands=1")).json() as { url: string };
  expect(withLedger.url).not.toBe(beforeLedger.url);
});

it("enforces path traversal, dataRoots, symlink protection, cache corruption recovery, and sidecar guards", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "rspi-dr-")), outside = await mkdtemp(join(tmpdir(), "rspi-out-"));
  try {
    const allowed = join(dataRoot, "allowed.tif"), secret = join(outside, "secret.tif");
    await writeFile(allowed, tinyTiff()); await writeFile(secret, tinyTiff()); await symlink(secret, join(root, "escape.tif"));
    const bounded = new Hono().route("/", ledgerRoutes(getProject, [dataRoot])).route("/", fileRoutes(getProject, [dataRoot]));
    expect((await bounded.request(`/api/projects/p/views/overview?path=${encodeURIComponent(allowed)}&size=2`)).status).toBe(200);
    expect((await bounded.request(`/api/projects/p/views/window?path=${encodeURIComponent(allowed)}&bbox=0,0,2,1&size=2`)).status).toBe(200);
    for (const [q, code] of [
      ["views/overview?path=../secret.tif", 400], ["views/window?path=sub/../../secret.tif&bbox=0,0,2,1", 400],
      [`views/overview?path=${encodeURIComponent(secret)}`, 403], [`views/window?path=${encodeURIComponent(secret)}&bbox=0,0,2,1`, 403],
      ["views/overview?path=escape.tif", 403], ["views/window?path=escape.tif&bbox=0,0,2,1", 403],
    ] as const) expect((await bounded.request(`/api/projects/p/${q}`)).status, q).toBe(code);

    const db = openDatabase(getProjectPaths(root).dbPath); db.exec("INSERT INTO tasks VALUES ('t1','goal','done',NULL)"); db.close();
    await writeFile(join(root, "in.tif"), tinyTiff());
    const meta = await (await req("views/window?path=in.tif&bbox=0,0,2,1&size=2")).json() as { url: string };
    const key = meta.url.split("/").at(-1)!.replace(/\.png$/, ""), cacheDir = join(root, ".pi/rspi/views-cache");
    const jsonFile = join(cacheDir, `${key}.json`), pngFile = join(cacheDir, `${key}.png`), origPng = await readFile(pngFile);
    await writeFile(jsonFile, "{corrupt");
    expect((await req("views/window?path=in.tif&bbox=0,0,2,1&size=2")).status).toBe(200);
    expect(JSON.parse(await readFile(jsonFile, "utf8"))).toMatchObject({ width: 2, height: 1 });
    await writeFile(pngFile, "NOTPNG00");
    expect((await req("views/window?path=in.tif&bbox=0,0,2,1&size=2")).status).toBe(200);
    expect(await readFile(pngFile)).toEqual(origPng);

    const outJson = join(outside, "o.json"), outSide = join(outside, "side");
    await writeFile(outJson, "{}"); await writeFile(outSide, "bad");
    await rm(jsonFile); await symlink(outJson, jsonFile);
    expect((await req("views/window?path=in.tif&bbox=0,0,2,1&size=2")).status).toBe(403);
    for (const sfx of ["-wal", "-shm", "-journal"]) {
      const t = getProjectPaths(root).dbPath + sfx;
      await rm(t, { force: true }); await symlink(outSide, t);
      expect((await req("tasks")).status, sfx).toBe(403);
      await rm(t, { force: true });
    }

    // Deleting ledger DB closes pooled connection cleanly and subsequent recreate is immediately visible
    for (const sfx of ["", "-wal", "-shm", "-journal"]) await rm(getProjectPaths(root).dbPath + sfx, { force: true });
    expect(await (await req("tasks")).json()).toEqual([]);
    const db2 = openDatabase(getProjectPaths(root).dbPath);
    try { db2.exec("INSERT INTO tasks VALUES ('t-recreated','fresh','done',NULL)"); } finally { db2.close(); }
    expect(await (await req("tasks")).json()).toEqual([{ taskId: "t-recreated", goal: "fresh", status: "done" }]);
  } finally { await rm(dataRoot, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

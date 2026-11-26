import { access, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, getProjectPaths } from "@rspi/core";
import type { GeoAsset } from "@rspi/protocol";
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

it("keeps fresh project queries read-only", async () => {
  for (const path of ["assets", "tasks"]) {
    const result = await request(path);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual([]);
  }
  expect((await request("assets/a1")).status).toBe(404);
  await expect(access(join(root, ".pi"))).rejects.toThrow();
});

it("queries active WAL rows, filters lists and returns current asset references and task files", async () => {
  const db = openDatabase(getProjectPaths(root).dbPath);
  try {
    db.exec(`
      INSERT INTO tasks VALUES ('t1','goal','done','{"taskId":"t1"}'),('t2','later','draft',NULL);
      INSERT INTO assets(asset_id, task_id, local_path, composite_hash, kind, spatial_json) VALUES
        ('a1','t1','a.tif','new','raster','{"frame":"geographic","crs":"EPSG:4326","bboxWgs84":[1,2,3,4]}'),
        ('a2','t2',NULL,NULL,'vector',NULL);
      INSERT INTO remote_refs(asset_id,server,composite_hash,handle,status) VALUES
        ('a1','m','new','current','ready'), ('a1','m','old','stale','ready');
    `);
    db.prepare("INSERT INTO asset_files VALUES ('a1',?,1,0,'hash')").run(join(root, "a.tif"));
    db.prepare("INSERT INTO asset_files VALUES ('a1',?,1,0,'sidecar')").run(join(root, "a.prj"));
    await mkdir(join(root, "outputs/t1"), { recursive: true });
    await writeFile(join(root, "outputs/t1/manifest.json"), '{"name":"manifest"}');
    const assets = await (await request("assets?taskId=t1&kind=raster")).json() as GeoAsset[];
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({
      assetId: "a1", taskId: "t1", companions: ["a.prj"],
      spatial: { bboxWgs84: [1, 2, 3, 4] }, remoteRefs: { m: { handle: "current" } }
    });
    expect(await (await request("assets/a1")).json()).toEqual(assets[0]);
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
function tinyTiff() {
  const tags = [[256, 3, 2], [257, 3, 1], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 122], [277, 3, 1], [278, 4, 1], [279, 4, 2]];
  const bytes = Buffer.alloc(124);
  bytes.write("II"); bytes.writeUInt16LE(42, 2); bytes.writeUInt32LE(8, 4); bytes.writeUInt16LE(tags.length, 8);
  tags.forEach(([id, type, value], i) => {
    const start = 10 + 12 * i;
    bytes.writeUInt16LE(id, start); bytes.writeUInt16LE(type, start + 2);
    bytes.writeUInt32LE(1, start + 4); bytes.writeUInt32LE(value, start + 8);
  });
  bytes[123] = 250;
  return bytes;
}

it("does not start another raster worker during backend shutdown", async () => {
  await writeFile(join(root, "local.tif"), tinyTiff());
  const db = openDatabase(getProjectPaths(root).dbPath);
  db.prepare("INSERT INTO assets(asset_id, local_path, kind) VALUES (?,?,?)").run("a1", "local.tif", "raster");
  db.close();
  const app = ledgerRoutes(getProject, [], AbortSignal.abort());
  expect((await app.request("/api/projects/p/views/overview?asset=a1")).status).toBe(503);
});

it("renders, coalesces identical requests, and gives a retrievable PNG path", async () => {
  const db = openDatabase(getProjectPaths(root).dbPath);
  db.exec("INSERT INTO assets(asset_id,kind,local_path) VALUES ('a1','raster','in.tif')");
  db.close();
  await writeFile(join(root, "in.tif"), tinyTiff());
  const path = "views/window?asset=a1&bbox=1,0,2,1&size=1";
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
  expect((await request("views/window?asset=a1&bbox=bad")).status).toBe(400);
  expect((await request("views/window?asset=a1&bbox=99,99,100,100")).status).toBe(422);
  expect((await request("views/overview?asset=missing")).status).toBe(404);
});

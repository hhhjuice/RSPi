import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeLedgers, openDatabase } from "../db/index.js";
import { getProjectPaths } from "../paths.js";
import {
  assetKind, describeFiles, getAsset, getAssetFiles, ledgerPath,
  listProjectAssets, upsertAsset, upsertAssetAsync, type AssetInput,
} from "./index.js";

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), "rspi-registry-")); });
afterEach(async () => { closeLedgers(); await rm(cwd, { recursive: true, force: true }); });

it("discovers world-file/ENVI/Shapefile companions, ignores .ovr, updates composite hash, and blocks symlink escape", async () => {
  await writeFile(join(cwd, "scene.tif"), "primary");
  await writeFile(join(cwd, "scene.tfw"), "old");
  await writeFile(join(cwd, "scene.tif.ovr"), "unused");
  await symlink(process.execPath, join(cwd, "outside.tif"));
  expect(() => upsertAsset(cwd, { localPath: "outside.tif", kind: "raster" })).toThrow(/之外/);

  const first = upsertAsset(cwd, { localPath: "scene.tif" });
  expect(listProjectAssets(cwd)).toHaveLength(1);
  expect(first).toMatchObject({ kind: "raster", companions: ["scene.tfw"] });
  expect(getAssetFiles(cwd, first.assetId)).toEqual([
    { path: "scene.tif", size: 7, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { path: "scene.tfw", size: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  await writeFile(join(cwd, "scene.tfw"), "changed sidecar");
  expect(upsertAsset(cwd, { assetId: first.assetId, localPath: "scene.tif" }).compositeHash).not.toBe(first.compositeHash);

  // Extensionless ENVI .hdr discovery & legacy "other" promotion
  await writeFile(join(cwd, "001"), "pixels"); await writeFile(join(cwd, "001.hdr"), "ENVI\n");
  expect(upsertAsset(cwd, { localPath: "001" })).toMatchObject({ kind: "raster", companions: ["001.hdr"] });
  await writeFile(join(cwd, "002"), "pixels");
  const prior = upsertAsset(cwd, { localPath: "002", kind: "other", dataRole: "quantitative", notes: "旧账本" });
  await writeFile(join(cwd, "002.HDR"), "ENVI\n");
  const refreshed = upsertAsset(cwd, { assetId: prior.assetId, localPath: "002" });
  expect(getAsset(cwd, prior.assetId)).toMatchObject({ kind: "raster", dataRole: "quantitative", notes: "旧账本", companions: ["002.HDR"] });
  expect(refreshed.compositeHash).not.toBe(prior.compositeHash);

  // Shapefile companions + extra companions dedupe/filter
  for (const ext of [".shp", ".shx", ".dbf", ".prj", ".cpg", ".qix"]) await writeFile(join(cwd, "p" + ext), ext);
  await writeFile(join(cwd, "extra.xml"), "<meta/>");
  const shp = upsertAsset(cwd, { localPath: "p.shp", companions: ["extra.xml", "extra.xml", "p.shp", "scene.tif.ovr"] });
  expect(shp.companions).toEqual(["extra.xml", "p.cpg", "p.dbf", "p.prj", "p.qix", "p.shx"]);
});

it("caches SHA-256 in hash_cache, prunes stale rows on change, and supports off-thread >8MB hashing", async () => {
  const filePath = join(cwd, "cached.tif");
  await writeFile(filePath, "initial-data");
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  try {
    const first = describeFiles(db, cwd, "cached.tif", []);
    expect(first.files[0].hash).toBe(createHash("sha256").update("initial-data").digest("hex"));
    const sentinel = "0".repeat(64);
    db.prepare("UPDATE hash_cache SET sha256=? WHERE realpath=?").run(sentinel, first.set.main);
    expect(describeFiles(db, cwd, "cached.tif", []).files[0].hash).toBe(sentinel);

    await writeFile(filePath, "updated-raster-payload");
    const refreshed = describeFiles(db, cwd, "cached.tif", []);
    expect(refreshed.files[0].hash).toBe(createHash("sha256").update("updated-raster-payload").digest("hex"));
    expect(db.prepare("SELECT COUNT(*) AS count FROM hash_cache WHERE realpath=?").get(first.set.main)).toEqual({ count: 1 });
  } finally { db.close(); }

  // >8 MiB async worker SHA-256 produces identical authentic 64-hex hash
  const big = Buffer.alloc(9 * 1024 * 1024, 0x41);
  await writeFile(join(cwd, "big.tif"), big);
  const asyncAsset = await upsertAssetAsync(cwd, { localPath: "big.tif" });
  expect(getAssetFiles(cwd, asyncAsset.assetId)[0].sha256).toBe(createHash("sha256").update(big).digest("hex"));
});

it("supports dataRoots, assetKind branches, missing kind guard, and rejects ledger auxiliary symlinks", async () => {
  const extDir = await mkdtemp(join(tmpdir(), "rspi-dataroot-"));
  try {
    await writeFile(join(extDir, "ext.tif"), "r"); await writeFile(join(extDir, "ext.tfw"), "w");
    const canon = await realpath(extDir);
    const asset = upsertAsset(cwd, { localPath: join(extDir, "ext.tif") }, [extDir]);
    expect(asset).toMatchObject({ kind: "raster", localPath: join(canon, "ext.tif"), companions: [join(canon, "ext.tfw")] });
  } finally { await rm(extDir, { recursive: true, force: true }); }

  const cases: Array<[string, string[] | undefined, string]> = [
    ["a.tif", undefined, "raster"], ["a.TIFF", undefined, "raster"], ["a.jp2", undefined, "raster"], ["a.vrt", undefined, "raster"],
    ["cube", ["cube.HDR"], "raster"], ["a.png", undefined, "image"], ["a.JPEG", undefined, "image"], ["a.webp", undefined, "image"],
    ["a.shp", undefined, "vector"], ["a.gpkg", undefined, "vector"], ["a.geojson", undefined, "vector"], ["a.kml", undefined, "vector"],
    ["a.csv", undefined, "table"], ["a.parquet", undefined, "table"], ["a.md", undefined, "report"], ["a.html", undefined, "report"],
    ["readme.txt", undefined, "other"], ["cube", undefined, "other"], ["cube", ["cube.txt"], "other"],
  ];
  for (const [f, s, want] of cases) expect(assetKind(f, s)).toBe(want);
  expect(() => upsertAsset(cwd, { notes: "missing" } as AssetInput)).toThrow(/未指定资产类型或本地文件/);

  closeLedgers();
  const { dbPath } = getProjectPaths(cwd);
  await mkdir(dirname(dbPath), { recursive: true });
  const dummy = join(cwd, "dummy"); await writeFile(dummy, "x");
  for (const s of ["-wal", "-shm", "-journal"]) {
    const link = dbPath + s; await rm(link, { force: true }); await symlink(dummy, link);
    try { expect(() => ledgerPath(cwd)).toThrow(/无效的账本辅助文件/); } finally { await rm(link, { force: true }); }
  }
});

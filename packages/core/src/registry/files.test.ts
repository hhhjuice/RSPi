import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDatabase } from "../db/index.js";
import { getProjectPaths } from "../paths.js";
import { assetKind, describeFiles } from "./files.js";
import {
  getAsset,
  getAssetFiles,
  ledgerPath,
  listProjectAssets,
  upsertAsset,
  type AssetInput,
} from "./index.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-registry-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

it("发现世界文件伴随文件并忽略 .ovr，伴随文件变更会更新复合哈希，拒绝越界符号链接", async () => {
  await writeFile(join(cwd, "scene.tif"), "primary");
  await writeFile(join(cwd, "scene.tfw"), "old");
  await writeFile(join(cwd, "scene.tif.ovr"), "unused");
  await symlink(process.execPath, join(cwd, "outside.tif"));

  expect(() => upsertAsset(cwd, { localPath: "outside.tif", kind: "raster" })).toThrow(/之外/);

  const first = upsertAsset(cwd, { localPath: "scene.tif" });
  expect(listProjectAssets(cwd)).toHaveLength(1);
  expect(first.kind).toBe("raster");
  expect(first.companions).toEqual(["scene.tfw"]);
  expect(getAssetFiles(cwd, first.assetId)).toEqual([
    { path: "scene.tif", size: 7, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { path: "scene.tfw", size: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);

  await writeFile(join(cwd, "scene.tfw"), "changed sidecar");
  const updated = upsertAsset(cwd, { assetId: first.assetId, localPath: "scene.tif" });
  expect(updated.compositeHash).not.toBe(first.compositeHash);
});

it("无扩展名 ENVI 文件可发现 .hdr 并归类为 raster，旧资产重新登记时更新分类", async () => {
  await writeFile(join(cwd, "001"), "hyperspectral-pixels");
  await writeFile(join(cwd, "001.hdr"), "ENVI\nsamples = 10\nlines = 10\nbands = 4\n");
  const envi = upsertAsset(cwd, { localPath: "001" });
  expect(envi.kind).toBe("raster");
  expect(envi.companions).toEqual(["001.hdr"]);

  await writeFile(join(cwd, "002"), "hyperspectral-pixels");
  const prior = upsertAsset(cwd, {
    localPath: "002",
    kind: "other",
    dataRole: "quantitative",
    notes: "旧账本",
  });
  await writeFile(join(cwd, "002.HDR"), "ENVI\nsamples = 10\nlines = 10\nbands = 4\n");
  const refreshed = upsertAsset(cwd, { assetId: prior.assetId, localPath: "002" });
  expect(getAsset(cwd, prior.assetId)).toMatchObject({
    kind: "raster",
    dataRole: "quantitative",
    notes: "旧账本",
    companions: ["002.HDR"],
  });
  expect(refreshed.compositeHash).not.toBe(prior.compositeHash);
});

it("发现 Shapefile 全部伴随文件", async () => {
  for (const ext of [".shp", ".shx", ".dbf", ".prj", ".cpg", ".qix"]) {
    await writeFile(join(cwd, "parcel" + ext), ext);
  }
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  try {
    const { set } = describeFiles(db, cwd, "parcel.shp", []);
    expect(set.companions.map((p) => basename(p))).toEqual([
      "parcel.cpg",
      "parcel.dbf",
      "parcel.prj",
      "parcel.qix",
      "parcel.shx",
    ]);
  } finally {
    db.close();
  }
});

it("命中 hash_cache 时复用缓存哈希，文件内容变更后重新计算并写入缓存", async () => {
  const filePath = join(cwd, "cached.tif");
  await writeFile(filePath, "initial-data");
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  try {
    const first = describeFiles(db, cwd, "cached.tif", []);
    const expectedFirst = createHash("sha256").update("initial-data").digest("hex");
    expect(first.files[0].hash).toBe(expectedFirst);

    const sentinel = "0".repeat(64);
    db.prepare("UPDATE hash_cache SET sha256 = ? WHERE realpath = ?").run(sentinel, first.set.main);
    const cached = describeFiles(db, cwd, "cached.tif", []);
    expect(cached.files[0].hash).toBe(sentinel);

    await writeFile(filePath, "updated-raster-payload");
    const refreshed = describeFiles(db, cwd, "cached.tif", []);
    const expectedUpdated = createHash("sha256").update("updated-raster-payload").digest("hex");
    expect(refreshed.files[0].hash).toBe(expectedUpdated);
    expect(refreshed.set.compositeHash).not.toBe(cached.set.compositeHash);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM hash_cache WHERE realpath = ?").get(first.set.main),
    ).toEqual({ count: 2 });
  } finally {
    db.close();
  }
});

it("upsertAsset 对传入的 extra companions 去重、排除主文件并过滤 .ovr", async () => {
  await writeFile(join(cwd, "img.tif"), "raster");
  await writeFile(join(cwd, "img.tfw"), "world");
  await writeFile(join(cwd, "extra.xml"), "<meta/>");
  await writeFile(join(cwd, "img.tif.ovr"), "pyramid");

  const asset = upsertAsset(cwd, {
    localPath: "img.tif",
    companions: ["img.tfw", "extra.xml", "extra.xml", "img.tif", "img.tif.ovr"],
  });
  expect(asset.companions).toEqual(["extra.xml", "img.tfw"]);
  expect(getAssetFiles(cwd, asset.assetId).map((f) => f.path)).toEqual([
    "img.tif",
    "extra.xml",
    "img.tfw",
  ]);
});

it("通过 dataRoots 发现工作区外资产及其伴随文件", async () => {
  const externalDir = await mkdtemp(join(tmpdir(), "rspi-dataroot-"));
  try {
    await writeFile(join(externalDir, "ext.tif"), "external-raster");
    await writeFile(join(externalDir, "ext.tfw"), "external-world");
    const canonicalDir = await realpath(externalDir);

    const asset = upsertAsset(cwd, { localPath: join(externalDir, "ext.tif") }, [externalDir]);
    expect(asset.kind).toBe("raster");
    expect(asset.localPath).toBe(join(canonicalDir, "ext.tif"));
    expect(asset.companions).toEqual([join(canonicalDir, "ext.tfw")]);
    expect(getAssetFiles(cwd, asset.assetId).map((f) => f.path)).toEqual([
      join(canonicalDir, "ext.tif"),
      join(canonicalDir, "ext.tfw"),
    ]);
  } finally {
    await rm(externalDir, { recursive: true, force: true });
  }
});

it("assetKind 正确识别所有资产类型分支", () => {
  for (const name of ["a.tif", "a.TIFF", "a.img", "a.dat", "a.bil", "a.bsq", "a.bip", "a.jp2", "a.vrt"]) {
    expect(assetKind(name)).toBe("raster");
  }
  expect(assetKind("cube", ["cube.HDR"])).toBe("raster");
  for (const name of ["a.png", "a.jpg", "a.JPEG", "a.webp"]) {
    expect(assetKind(name)).toBe("image");
  }
  for (const name of ["a.shp", "a.gpkg", "a.geojson", "a.kml"]) {
    expect(assetKind(name)).toBe("vector");
  }
  for (const name of ["a.csv", "a.tsv", "a.parquet"]) {
    expect(assetKind(name)).toBe("table");
  }
  for (const name of ["a.md", "a.pdf", "a.html"]) {
    expect(assetKind(name)).toBe("report");
  }
  expect(assetKind("readme.txt")).toBe("other");
  expect(assetKind("cube")).toBe("other");
  expect(assetKind("cube", ["cube.txt"])).toBe("other");
});

it("未指定 kind 且未提供 localPath 时 upsertAsset 抛错", () => {
  expect(() => upsertAsset(cwd, { notes: "missing kind and path" } as AssetInput)).toThrow(
    /未指定资产类型或本地文件/,
  );
});

it("ledgerPath 拒绝 -wal、-shm、-journal 符号链接", async () => {
  const { dbPath } = getProjectPaths(cwd);
  await mkdir(dirname(dbPath), { recursive: true });
  const target = join(cwd, "dummy");
  await writeFile(target, "x");

  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const linkPath = dbPath + suffix;
    await symlink(target, linkPath);
    try {
      expect(() => ledgerPath(cwd)).toThrow(/无效的账本辅助文件/);
    } finally {
      await rm(linkPath, { force: true });
    }
  }
});

import { createHash } from "node:crypto";
import { closeSync, fstatSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openAssetFd, resolveAssetFile } from "../registry/paths.js";
import type { GeoAsset } from "@rspi/protocol";

const rasters = [".tif", ".tiff", ".img", ".dat", ".bil", ".bsq", ".bip", ".jp2", ".vrt"];
const images = [".png", ".jpg", ".jpeg", ".webp"];

export function assetKind(path: string, sidecars: readonly string[] = []): GeoAsset["kind"] {
  const ext = extname(path).toLowerCase();
  if (rasters.includes(ext)) return "raster";
  if (images.includes(ext)) return "image";
  if ([".shp", ".gpkg", ".geojson", ".kml"].includes(ext)) return "vector";
  if ([".csv", ".tsv", ".parquet"].includes(ext)) return "table";
  if ([".md", ".pdf", ".html"].includes(ext)) return "report";
  if (!ext && sidecars.some((file) => extname(file).toLowerCase() === ".hdr")) return "raster";
  return "other";
}

export interface FileSet {
  main: string;
  companions: string[];
  compositeHash: string;
  totalBytes: number;
}
interface FileRecord {
  path: string;
  size: number;
  mtime: number;
  hash: string;
}

function companions(main: string): string[] {
  const ext = extname(main);
  const base = join(dirname(main), basename(main, ext));
  if (ext.toLowerCase() === ".shp")
    return [".shx", ".dbf", ".prj", ".cpg", ".qix"].map((suffix) => base + suffix);
  if (!ext) return [main + ".hdr", main + ".aux.xml", main + ".msk"];
  if (!rasters.includes(ext.toLowerCase()) && !images.includes(ext.toLowerCase())) return [];
  return [
    main + ".aux.xml",
    main + ".msk",
    main + ".hdr",
    ...[".tfw", ".tifw", ".jgw", ".pgw", ".wld", ".rpc", ".rpb", "_rpc.txt", ".hdr"].map(
      (suffix) => base + suffix,
    ),
  ];
}

function inspectFile(db: DatabaseSync, cwd: string, path: string, dataRoots: readonly string[]): FileRecord {
  const fd = openAssetFd(cwd, path, dataRoots);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error("资产需要普通文件");
    const key = [path, before.size, before.mtimeMs] as const;
    const cached = db
      .prepare("SELECT sha256 FROM hash_cache WHERE realpath=? AND size=? AND mtime=?")
      .get(...key);
    let hash = cached?.sha256?.toString();
    if (!hash) {
      const digest = createHash("sha256");
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      for (let n; (n = readSync(fd, chunk)) > 0; ) digest.update(chunk.subarray(0, n));
      const after = fstatSync(fd);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs)
        throw new Error("资产在读取过程中发生变化");
      hash = digest.digest("hex");
      db.prepare("INSERT OR IGNORE INTO hash_cache VALUES(?,?,?,?)").run(...key, hash);
    }
    return { path, hash, size: before.size, mtime: before.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

export function describeFiles(
  db: DatabaseSync,
  cwd: string,
  path: string,
  dataRoots: readonly string[],
  extra: string[] = [],
) {
  const main = resolveAssetFile(cwd, path, dataRoots);
  const expected = new Set(companions(main).map((path) => basename(path).toLowerCase()));
  const discovered = expected.size
    ? readdirSync(dirname(main))
        .filter((name) => expected.has(name.toLowerCase()))
        .map((name) => join(dirname(main), name))
    : [];
  const candidates = [...discovered, ...extra].filter((p) => extname(p).toLowerCase() !== ".ovr");
  const sidecars = [...new Set(candidates.map((p) => resolveAssetFile(cwd, p, dataRoots)))]
    .filter((p) => p !== main)
    .sort();
  const files = [main, ...sidecars].map((p) => inspectFile(db, cwd, p, dataRoots));
  const set: FileSet = {
    main,
    companions: sidecars,
    totalBytes: files.reduce((n, file) => n + file.size, 0),
    compositeHash: createHash("sha256")
      .update(files.map((file) => file.hash).join(""))
      .digest("hex"),
  };
  return { files, set };
}

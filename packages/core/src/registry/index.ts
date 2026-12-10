import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { GeoAsset } from "@rspi/protocol";
import { withLedger, withTx } from "../db/index.js";
import { canonicalTarget, containsPath, getProjectPaths, openAssetFd, projectTarget, resolveAssetFile } from "../paths.js";

const KINDS: ReadonlyArray<readonly [GeoAsset["kind"], Set<string>]> = [
  ["raster", new Set([".tif", ".tiff", ".img", ".dat", ".bil", ".bsq", ".bip", ".jp2", ".vrt"])],
  ["image", new Set([".png", ".jpg", ".jpeg", ".webp"])], ["vector", new Set([".shp", ".gpkg", ".geojson", ".kml"])],
  ["table", new Set([".csv", ".tsv", ".parquet"])], ["report", new Set([".md", ".pdf", ".html"])],
];
const SYNC_HASH_LIMIT = 8 << 20, CHUNK = Buffer.allocUnsafe(1 << 20);
export interface FileSet { main: string; companions: string[]; compositeHash: string; }
interface FileRec { path: string; size: number; mtime: number; hash: string; }
export type AssetInput = Omit<GeoAsset, "assetId"> & { assetId?: string };
type LocalInput = Omit<AssetInput, "kind"> & { localPath: string; kind?: GeoAsset["kind"] };

export function assetKind(path: string, sidecars: readonly string[] = []): GeoAsset["kind"] {
  const ext = extname(path).toLowerCase();
  for (const [k, s] of KINDS) if (s.has(ext)) return k;
  return !ext && sidecars.some((f) => extname(f).toLowerCase() === ".hdr") ? "raster" : "other";
}

function expectedCompanions(main: string): Set<string> {
  const ext = extname(main), low = ext.toLowerCase(), base = basename(main, ext);
  const raw = low === ".shp" ? [".shx", ".dbf", ".prj", ".cpg", ".qix"].map((s) => base + s)
    : !ext ? [base + ".hdr", base + ".aux.xml", base + ".msk"]
    : KINDS[0][1].has(low) || KINDS[1][1].has(low) ? [basename(main) + ".aux.xml", basename(main) + ".msk", basename(main) + ".hdr", ...[".tfw", ".tifw", ".jgw", ".pgw", ".wld", ".rpc", ".rpb", "_rpc.txt", ".hdr"].map((s) => base + s)] : [];
  return new Set(raw.map((n) => n.toLowerCase()));
}

interface DeferredFile { path: string; size: number; mtime: number; dev: bigint; ino: bigint; sizeBig: bigint; mtimeNs: bigint; }
interface HashWorkerSlot { worker: Worker; pending: Map<number, [((h: string) => void), ((e: Error) => void)]>; }
const dirCache = new Map<string, { sig: string; files: Map<string, string[]> }>();
function cachedDir(dir: string) {
  const s = statSync(dir, { bigint: true }), sig = `${s.ino}:${s.mtimeNs}:${s.ctimeNs}`, hit = dirCache.get(dir);
  if (hit?.sig === sig) return hit.files;
  const files = new Map<string, string[]>();
  for (const n of readdirSync(dir)) {
    const k = n.toLowerCase(), list = files.get(k);
    if (list) list.push(join(dir, n)); else files.set(k, [join(dir, n)]);
  }
  if (dirCache.size > 64) dirCache.clear();
  dirCache.set(dir, { sig, files });
  return files;
}

const WORKER_SRC = `import{parentPort}from"node:worker_threads";import{createHash}from"node:crypto";import{closeSync,constants,fstatSync,openSync,readSync}from"node:fs";const b=Buffer.allocUnsafe(1<<20);parentPort.on("message",({id,path,dev,ino,size,mtimeNs})=>{try{const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);try{const s=fstatSync(fd,{bigint:true});if(!s.isFile()||s.dev!==dev||s.ino!==ino||s.size!==size||s.mtimeNs!==mtimeNs)throw new Error("资产在读取过程中发生变化");const h=createHash("sha256");for(let n;(n=readSync(fd,b))>0;)h.update(b.subarray(0,n));const a=fstatSync(fd,{bigint:true});if(a.dev!==s.dev||a.ino!==s.ino||a.size!==s.size||a.mtimeNs!==s.mtimeNs)throw new Error("资产在读取过程中发生变化");parentPort.postMessage({id,sha256:h.digest("hex")});}finally{closeSync(fd);}}catch(e){parentPort.postMessage({id,error:e instanceof Error?e.message:String(e)});}});`;
let hashWorker: HashWorkerSlot | undefined, hashSeq = 0, workerIdle: NodeJS.Timeout | undefined;

function hashInWorker(f: DeferredFile): Promise<string> {
  clearTimeout(workerIdle);
  workerIdle = undefined;
  if (!hashWorker) {
    const worker = new Worker(WORKER_SRC, { eval: true });
    const pending = new Map<number, [((h: string) => void), ((e: Error) => void)]>();
    const slot: HashWorkerSlot = { worker, pending };
    const failAll = (err: Error) => {
      if (hashWorker === slot) { hashWorker = undefined; clearTimeout(workerIdle); workerIdle = undefined; }
      for (const p of pending.values()) p[1](err);
      pending.clear();
    };
    worker.on("message", (m: { id: number; sha256?: string; error?: string }) => {
      const p = pending.get(m.id); pending.delete(m.id);
      if (p) m.error ? p[1](new Error(m.error)) : p[0](m.sha256!);
      if (!pending.size && hashWorker === slot) {
        worker.unref();
        workerIdle = setTimeout(() => { if (hashWorker === slot) { hashWorker = undefined; void worker.terminate(); } }, 60_000).unref();
      }
    });
    worker.on("error", failAll);
    worker.on("exit", (code) => failAll(new Error(`哈希工作线程异常退出 (${code})`)));
    worker.unref();
    hashWorker = slot;
  }
  const slot = hashWorker, id = ++hashSeq;
  slot.worker.ref();
  return new Promise((res, rej) => {
    slot.pending.set(id, [res, rej]);
    try { slot.worker.postMessage({ id, path: f.path, dev: f.dev, ino: f.ino, size: f.sizeBig, mtimeNs: f.mtimeNs }); }
    catch (e) { slot.pending.delete(id); rej(e instanceof Error ? e : new Error(String(e))); }
  });
}

const saveHash = (db: DatabaseSync, p: string, sz: number, mt: number, h: string) => {
  db.prepare("DELETE FROM hash_cache WHERE realpath=? AND (size!=? OR mtime!=?)").run(p, sz, mt);
  db.prepare("INSERT OR REPLACE INTO hash_cache VALUES(?,?,?,?)").run(p, sz, mt, h);
};

function readOrHashFd(db: DatabaseSync, cwd: string, path: string, roots: readonly string[], defer: boolean): FileRec | DeferredFile {
  const fd = openAssetFd(cwd, path, roots);
  try {
    const b = fstatSync(fd); if (!b.isFile()) throw new Error("资产需要普通文件");
    const hit = db.prepare("SELECT sha256 FROM hash_cache WHERE realpath=? AND size=? AND mtime=?").get(path, b.size, b.mtimeMs)?.sha256?.toString();
    if (hit) return { path, hash: hit, size: b.size, mtime: b.mtimeMs };
    if (defer && b.size > SYNC_HASH_LIMIT) {
      const bs = fstatSync(fd, { bigint: true });
      if (!bs.isFile() || Number(bs.size) !== b.size) throw new Error("资产在读取过程中发生变化");
      return { path, size: b.size, mtime: b.mtimeMs, dev: bs.dev, ino: bs.ino, sizeBig: bs.size, mtimeNs: bs.mtimeNs };
    }
    const dig = createHash("sha256");
    for (let n; (n = readSync(fd, CHUNK)) > 0; ) dig.update(CHUNK.subarray(0, n));
    const a = fstatSync(fd); if (a.size !== b.size || a.mtimeMs !== b.mtimeMs) throw new Error("资产在读取过程中发生变化");
    const hash = dig.digest("hex"); saveHash(db, path, b.size, b.mtimeMs, hash);
    return { path, hash, size: b.size, mtime: b.mtimeMs };
  } finally { closeSync(fd); }
}

function resolveCandidates(cwd: string, path: string, roots: readonly string[], extra: string[] = []) {
  const main = resolveAssetFile(cwd, path, roots), exp = expectedCompanions(main), dir = exp.size ? cachedDir(dirname(main)) : undefined;
  const found = [...exp].flatMap((n) => dir?.get(n) ?? []);
  return { main, sidecars: [...new Set([...found, ...extra].filter((p) => extname(p).toLowerCase() !== ".ovr").map((p) => resolveAssetFile(cwd, p, roots)))].filter((p) => p !== main).sort() };
}
const toFileSet = (main: string, sidecars: string[], files: FileRec[]) => ({ files, set: { main, companions: sidecars, compositeHash: createHash("sha256").update(files.map((f) => f.hash).join("")).digest("hex") } as FileSet });

export function describeFiles(db: DatabaseSync, cwd: string, path: string, roots: readonly string[], extra: string[] = []) {
  const { main, sidecars } = resolveCandidates(cwd, path, roots, extra);
  return toFileSet(main, sidecars, [main, ...sidecars].map((p) => readOrHashFd(db, cwd, p, roots, false) as FileRec));
}

export function ledgerPath(cwd: string): string {
  const p = projectTarget(cwd, getProjectPaths(cwd).dbPath);
  for (const s of ["-shm", "-wal", "-journal"]) if (lstatSync(p + s, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("无效的账本辅助文件");
  return p;
}

const storedPath = (cwd: string, p: string) => { const r = realpathSync(cwd); return containsPath(r, p) ? relative(r, p) : p; };
const JOIN_SQL = "SELECT a.*,f.realpath AS fp,f.size AS fs,f.sha256 AS fh FROM assets a LEFT JOIN asset_files f ON f.asset_id=a.asset_id";

function queryAssets(s: (sql: string) => StatementSync, cwd: string, where = "", params: string[] = []) {
  const rows = s(`${JOIN_SQL}${where} ORDER BY a.rowid,f.realpath`).all(...params) as Record<string, unknown>[];
  const canon = realpathSync(cwd), root = resolve(cwd);
  const norm = (p: string) => { const r = relative(root, resolve(cwd, p)); return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep) ? resolve(canon, r) : resolve(cwd, p); };
  const map = new Map<string, GeoAsset & { _files: Array<{ path: string; size: number; sha256: string }>; _m?: string }>();
  for (const r of rows) {
    const id = String(r.asset_id);
    let a = map.get(id);
    if (!a) {
      const lp = r.local_path ? String(r.local_path) : undefined;
      a = { assetId: id, taskId: r.task_id ? String(r.task_id) : undefined, localPath: lp, kind: r.kind as GeoAsset["kind"], dataRole: (r.data_role as GeoAsset["dataRole"]) ?? undefined, notes: r.notes != null ? String(r.notes) : undefined, spatial: r.spatial_json ? JSON.parse(String(r.spatial_json)) : undefined, spectral: r.spectral_json ? JSON.parse(String(r.spectral_json)) : undefined, producedBy: r.produced_by_json ? JSON.parse(String(r.produced_by_json)) : undefined, compositeHash: r.composite_hash ? String(r.composite_hash) : undefined, _m: lp ? norm(lp) : undefined, _files: [] };
      map.set(id, a);
    }
    if (r.fp) {
      const fp = String(r.fp), nf = norm(fp), rel = relative(canon, nf), disp = rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? fp : rel;
      a._files.push({ path: disp, size: Number(r.fs), sha256: String(r.fh) });
      if (nf !== a._m) (a.companions ??= []).push(disp);
    }
  }
  return [...map.values()].map(({ _m, ...a }) => { const mRel = _m ? storedPath(cwd, _m) : undefined; a._files.sort((x, y) => Number(y.path === mRel) - Number(x.path === mRel)); return a; });
}

const readLedger = <T>(cwd: string, fn: (db: DatabaseSync, s: (sql: string) => StatementSync) => T): T | undefined => { const p = ledgerPath(cwd); return existsSync(p) ? withLedger(p, true, fn) : undefined; };
const strip = ({ _files, ...a }: GeoAsset & { _files: unknown }): GeoAsset => a;
function whereClause(ids?: readonly string[], taskId?: string): [string, string[]] {
  const c = [...(ids?.length ? [`a.asset_id IN (${ids.map(() => "?").join(",")})`] : []), ...(taskId !== undefined ? ["a.task_id=?"] : [])];
  return [c.length ? ` WHERE ${c.join(" OR ")}` : "", [...(ids ?? []), ...(taskId !== undefined ? [taskId] : [])]];
}

export const listProjectAssets = (cwd: string, taskId?: string): GeoAsset[] => readLedger(cwd, (_, s) => queryAssets(s, cwd, ...whereClause(undefined, taskId)).map(strip)) ?? [];
export const listAssetsByIdsOrTask = (cwd: string, ids: readonly string[], taskId?: string): GeoAsset[] => (!ids.length && !taskId) ? [] : (readLedger(cwd, (_, s) => queryAssets(s, cwd, ...whereClause(ids, taskId)).map(strip)) ?? []);
export const listAssetsWithFiles = (cwd: string, ids: readonly string[], taskId?: string) => readLedger(cwd, (_, s) => queryAssets(s, cwd, ...whereClause(ids, taskId)).map(({ _files, ...a }) => ({ ...a, sha256: _files[0]?.sha256, files: _files }))) ?? [];
export const getAssetFiles = (cwd: string, id: string) => readLedger(cwd, (_, s) => queryAssets(s, cwd, " WHERE a.asset_id=?", [id])[0]?._files ?? []) ?? [];

function findInDb(s: (sql: string) => StatementSync, cwd: string, ref: string): GeoAsset | undefined {
  const hit = queryAssets(s, cwd, " WHERE a.asset_id=?", [ref])[0]; if (hit) return strip(hit);
  const act = canonicalTarget(resolve(cwd, ref)), m = s("SELECT asset_id FROM assets WHERE local_path IN (?,?,?) ORDER BY rowid LIMIT 1").get(ref, act, storedPath(cwd, act));
  return m ? strip(queryAssets(s, cwd, " WHERE a.asset_id=?", [String(m.asset_id)])[0]) : undefined;
}
export const getAsset = (cwd: string, ref: string): GeoAsset | undefined => readLedger(cwd, (_, s) => findInDb(s, cwd, ref));

export function isDisplayOnlyRef(cwd: string, val: string, roots: readonly string[] = []): string | undefined {
  return readLedger(cwd, (_, s) => {
    const chk = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        if (r.data_role === "display_only") return String(r.asset_id);
        if (r.produced_by_json) try { if (JSON.parse(String(r.produced_by_json)).tool === "geo_view") return String(r.asset_id); } catch { /* ignore */ }
      }
    };
    const exact = chk(s("SELECT asset_id,data_role,produced_by_json FROM assets WHERE (asset_id=? OR local_path=?) AND (data_role='display_only' OR produced_by_json LIKE '%geo_view%')").all(val, val) as Record<string, unknown>[]);
    if (exact || !val || val.includes("\0") || val.length >= 4096 || !statSync(resolve(cwd, val), { throwIfNoEntry: false })?.isFile()) return exact;
    try {
      const res = resolveAssetFile(cwd, resolve(cwd, val), roots);
      return chk(s("SELECT asset_id,data_role,produced_by_json FROM assets WHERE local_path IN (?,?) AND (data_role='display_only' OR produced_by_json LIKE '%geo_view%')").all(res, storedPath(cwd, res)) as Record<string, unknown>[]);
    } catch { return; }
  });
}

function commitUpsert(path: string, cwd: string, data: AssetInput | LocalInput, inspected?: { files: FileRec[]; set: FileSet }): GeoAsset {
  const lp = inspected && storedPath(cwd, inspected.set.main);
  return withTx(path, (_, s) => {
    const prior = data.assetId ? queryAssets(s, cwd, " WHERE a.asset_id=?", [data.assetId])[0] : lp ? findInDb(s, cwd, lp) : undefined;
    const files = inspected?.set, inf = files && assetKind(files.main, files.companions);
    const kind = data.kind ?? (prior?.kind === "other" && inf === "raster" && files && !extname(files.main) ? "raster" : prior?.kind ?? inf);
    if (!kind) throw new Error("未指定资产类型或本地文件");
    const id = prior?.assetId ?? data.assetId ?? "a" + s("SELECT coalesce(max(CAST(substr(asset_id,2) AS INTEGER)),0)+1 AS n FROM assets WHERE asset_id GLOB 'a[0-9]*'").get()!.n;
    const a = { ...prior, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) } as Partial<AssetInput>;
    s("INSERT INTO assets VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(asset_id) DO UPDATE SET task_id=excluded.task_id,local_path=excluded.local_path,composite_hash=excluded.composite_hash,kind=excluded.kind,data_role=excluded.data_role,spatial_json=excluded.spatial_json,spectral_json=excluded.spectral_json,produced_by_json=excluded.produced_by_json,notes=excluded.notes")
      .run(id, a.taskId ?? null, lp ?? a.localPath ?? null, inspected?.set.compositeHash ?? a.compositeHash ?? null, kind, a.dataRole ?? null, a.spatial ? JSON.stringify(a.spatial) : null, a.spectral ? JSON.stringify(a.spectral) : null, a.producedBy ? JSON.stringify(a.producedBy) : null, a.notes ?? null);
    if (inspected) { s("DELETE FROM asset_files WHERE asset_id=?").run(id); const ins = s("INSERT INTO asset_files VALUES(?,?,?,?,?)"); for (const f of inspected.files) ins.run(id, f.path, f.size, f.mtime, f.hash); }
    return strip(queryAssets(s, cwd, " WHERE a.asset_id=?", [id])[0]);
  });
}

export const upsertAsset = (cwd: string, data: AssetInput | LocalInput, roots: readonly string[] = []): GeoAsset => {
  const path = ledgerPath(cwd);
  return commitUpsert(path, cwd, data, data.localPath ? withLedger(path, false, (db) => describeFiles(db, cwd, data.localPath!, roots, data.companions)) : undefined);
};

export async function upsertAssetAsync(cwd: string, data: AssetInput | LocalInput, roots: readonly string[] = []): Promise<GeoAsset> {
  const path = ledgerPath(cwd);
  let inspected: { files: FileRec[]; set: FileSet } | undefined;
  if (data.localPath) {
    const { main, sidecars } = resolveCandidates(cwd, data.localPath, roots, data.companions), files: FileRec[] = [];
    let usedWorker = false;
    for (const p of [main, ...sidecars]) {
      const r = withLedger(path, false, (db) => readOrHashFd(db, cwd, p, roots, true));
      if ("hash" in r) files.push(r);
      else {
        usedWorker = true;
        const hash = await hashInWorker(r);
        const verified = resolveAssetFile(cwd, r.path, roots), vs = statSync(verified, { bigint: true });
        if (verified !== r.path || !vs.isFile() || vs.dev !== r.dev || vs.ino !== r.ino || vs.size !== r.sizeBig || vs.mtimeNs !== r.mtimeNs)
          throw new Error("资产在读取过程中发生变化");
        withLedger(path, false, (db) => saveHash(db, r.path, r.size, r.mtime, hash));
        files.push({ path: r.path, size: r.size, mtime: r.mtime, hash });
      }
    }
    if (usedWorker && resolveAssetFile(cwd, data.localPath, roots) !== main) throw new Error("资产在读取过程中发生变化");
    inspected = toFileSet(main, sidecars, files);
  }
  return commitUpsert(path, cwd, data, inspected);
}

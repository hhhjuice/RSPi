import { existsSync, lstatSync, realpathSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import type { GeoAsset } from "@rspi/protocol";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../db/index.js";
import { getProjectPaths } from "../paths.js";
import { assetKind, describeFiles } from "../transfer/files.js";
import { canonicalTarget, containsPath, projectTarget } from "./paths.js";
import { listAssets } from "./rows.js";

export function ledgerPath(cwd: string): string {
  const path = projectTarget(cwd, getProjectPaths(cwd).dbPath);
  for (const suffix of ["-shm", "-wal", "-journal"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("无效的账本辅助文件");
  }
  return path;
}

function readLedger<T>(cwd: string, read: (db: DatabaseSync) => T): T | undefined {
  const path = ledgerPath(cwd);
  if (!existsSync(path)) return;
  const db = openDatabase(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    return read(db);
  } finally {
    db.close();
  }
}

export function listProjectAssets(cwd: string, taskId?: string): GeoAsset[] {
  return readLedger(cwd, (db) => listAssets(db, cwd, { taskId })) ?? [];
}

function storedPath(cwd: string, path: string) {
  const root = realpathSync(cwd);
  return containsPath(root, path) ? relative(root, path) : path;
}

function find(db: DatabaseSync, cwd: string, idOrPath: string): GeoAsset | undefined {
  const direct = listAssets(db, cwd, { assetId: idOrPath })[0];
  if (direct) return direct;
  const actual = canonicalTarget(resolve(cwd, idOrPath));
  const match = db
    .prepare("SELECT asset_id FROM assets WHERE local_path IN (?,?,?) ORDER BY rowid LIMIT 1")
    .get(idOrPath, actual, storedPath(cwd, actual));
  return match && listAssets(db, cwd, { assetId: String(match.asset_id) })[0];
}

export function getAsset(cwd: string, idOrPath: string): GeoAsset | undefined {
  return readLedger(cwd, (db) => find(db, cwd, idOrPath));
}

export function getAssetFiles(
  cwd: string,
  assetId: string,
): Array<{ path: string; size: number; sha256: string }> {
  return (
    readLedger(cwd, (db) => {
      const row = db.prepare("SELECT local_path FROM assets WHERE asset_id=?").get(assetId);
      const main = row?.local_path
        ? storedPath(cwd, canonicalTarget(resolve(cwd, String(row.local_path))))
        : undefined;
      const files = db
        .prepare("SELECT realpath,size,sha256 FROM asset_files WHERE asset_id=? ORDER BY realpath")
        .all(assetId);
      return files
        .map((f) => ({
          path: storedPath(cwd, canonicalTarget(resolve(cwd, String(f.realpath)))),
          size: Number(f.size),
          sha256: String(f.sha256),
        }))
        .sort((a, b) => Number(b.path === main) - Number(a.path === main));
    }) ?? []
  );
}

interface UsageDelta {
  taskId: string;
  stepId?: string;
  bytesUp?: number;
  bytesDown?: number;
}

export function recordTransfer(db: DatabaseSync, usage: UsageDelta) {
  db.prepare(
    `INSERT INTO transfer_usage(task_id,step_id,bytes_up,bytes_down) VALUES(?,?,?,?)
    ON CONFLICT(task_id,step_id) DO UPDATE SET bytes_up=bytes_up+excluded.bytes_up,bytes_down=bytes_down+excluded.bytes_down`,
  ).run(usage.taskId, usage.stepId ?? "", usage.bytesUp ?? 0, usage.bytesDown ?? 0);
}

export function getTransferUsage(
  cwd: string,
  taskId: string,
  stepId?: string,
): { bytesUp: number; bytesDown: number } {
  return (
    readLedger(cwd, (db) => {
      if (Number(db.prepare("PRAGMA user_version").get()?.user_version) < 2) return;
      const extra = stepId === undefined ? "" : " AND step_id=?";
      const row = db
        .prepare(
          "SELECT sum(bytes_up) AS bytesUp,sum(bytes_down) AS bytesDown FROM transfer_usage WHERE task_id=?" +
            extra,
        )
        .get(taskId, ...(stepId === undefined ? [] : [stepId]));
      return { bytesUp: Number(row?.bytesUp), bytesDown: Number(row?.bytesDown) };
    }) ?? { bytesUp: 0, bytesDown: 0 }
  );
}

export type AssetInput = Omit<GeoAsset, "assetId"> & { assetId?: string };
type LocalAssetInput = Omit<AssetInput, "kind"> & { localPath: string; kind?: GeoAsset["kind"] };

export function upsertAsset(
  cwd: string,
  data: AssetInput | LocalAssetInput,
  dataRoots: readonly string[] = [],
  usage?: UsageDelta,
): GeoAsset {
  const db = openDatabase(ledgerPath(cwd));
  try {
    // Hash outside the writer transaction so other processes can record progress.
    const inspected = data.localPath
      ? describeFiles(db, cwd, data.localPath, dataRoots, data.companions)
      : undefined;
    const localPath = inspected && storedPath(cwd, inspected.set.main);
    db.exec("BEGIN IMMEDIATE");
    const prior = data.assetId
      ? listAssets(db, cwd, { assetId: data.assetId })[0]
      : localPath
        ? find(db, cwd, localPath)
        : undefined;
    const files = inspected?.set;
    const inferredKind = files && assetKind(files.main, files.companions);
    const isLegacyEnvi = prior?.kind === "other" && inferredKind === "raster" && files && !extname(files.main);
    const kind = data.kind ?? (isLegacyEnvi ? "raster" : prior?.kind ?? inferredKind);
    if (!kind) throw new Error("未指定资产类型或本地文件");
    const id =
      prior?.assetId ??
      data.assetId ??
      "a" +
        db
          .prepare(
            "SELECT coalesce(max(CAST(substr(asset_id,2) AS INTEGER)),0)+1 AS next FROM assets WHERE asset_id GLOB 'a[0-9]*'",
          )
          .get()!.next;
    const a = {
      ...prior,
      ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
    } as Partial<AssetInput>;
    const hash = inspected?.set.compositeHash ?? a.compositeHash ?? null;
    db.prepare(
      `INSERT INTO assets VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(asset_id) DO UPDATE SET task_id=excluded.task_id, local_path=excluded.local_path,
      composite_hash=excluded.composite_hash,kind=excluded.kind,data_role=excluded.data_role,spatial_json=excluded.spatial_json,
      spectral_json=excluded.spectral_json,produced_by_json=excluded.produced_by_json,notes=excluded.notes`,
    ).run(
      id,
      a.taskId ?? null,
      localPath ?? a.localPath ?? null,
      hash,
      kind,
      a.dataRole ?? null,
      a.spatial ? JSON.stringify(a.spatial) : null,
      a.spectral ? JSON.stringify(a.spectral) : null,
      a.producedBy ? JSON.stringify(a.producedBy) : null,
      a.notes ?? null,
    );
    if (inspected) {
      db.prepare("DELETE FROM asset_files WHERE asset_id=?").run(id);
      const insert = db.prepare("INSERT INTO asset_files VALUES (?,?,?,?,?)");
      for (const file of inspected.files) insert.run(id, file.path, file.size, file.mtime, file.hash);
    }
    if (hash && data.remoteRefs && (!data.compositeHash || data.compositeHash === hash)) {
      const ref =
        db.prepare(`INSERT INTO remote_refs(asset_id,server,composite_hash,handle,status,staged_at,expires_at,download_url)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(asset_id,server,composite_hash) DO UPDATE SET handle=excluded.handle,
        status=excluded.status, staged_at=excluded.staged_at, expires_at=excluded.expires_at, download_url=excluded.download_url`);
      for (const r of Object.values(data.remoteRefs))
        ref.run(
          id,
          r.server,
          hash,
          r.handle,
          r.status,
          r.stagedAt ?? null,
          r.expiresAt ?? null,
          r.downloadUrl ?? null,
        );
    }
    if (usage) recordTransfer(db, usage);
    const result = listAssets(db, cwd, { assetId: id })[0];
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  } // Closing a failed transaction rolls it back.
}

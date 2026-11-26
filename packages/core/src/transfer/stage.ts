import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { loadConfig, type RspiConfig } from "../config.js";
import { openDatabase } from "../db/index.js";
import { getAsset, ledgerPath, recordTransfer, upsertAsset } from "../registry/index.js";
import { openAssetFd } from "../registry/paths.js";
import { assetKind, describeFiles } from "./files.js";
import { HttpTransferAdapter } from "./http.js";
import type { GeoAsset } from "@rspi/protocol";

export interface StageOptions {
  config?: RspiConfig;
  taskId?: string;
  stepId?: string;
  force?: boolean;
  signal?: AbortSignal;
  confirmUpload?: (bytes: number, asset: GeoAsset) => Promise<boolean>;
  onProgress?: (bytes: number, total: number) => void;
  onAsset?: (asset: GeoAsset) => void;
}

export async function stageAssets(cwd: string, assets: string[], server: string, options: StageOptions = {}) {
  const config = options.config ?? loadConfig({ workspace: cwd }).config;
  if (!Object.hasOwn(config.transfer.servers, server)) throw new Error("没有配置传输服务器 " + server);
  const adapter = new HttpTransferAdapter(config.transfer.servers[server]);
  const signal = options.signal ?? new AbortController().signal;
  const db = openDatabase(ledgerPath(cwd));
  const result: Array<{ assetId: string; handle: string }> = [];
  try {
    for (const value of assets) {
      signal.throwIfAborted();
      const prior = getAsset(cwd, value);
      if (prior && !prior.localPath) {
        const ref = prior.remoteRefs?.[server];
        if (
          options.force ||
          !ref ||
          ref.status !== "ready" ||
          (ref.expiresAt && Date.parse(ref.expiresAt) <= Date.now())
        ) {
          throw new Error("资产缺少可用句柄和本地文件：" + prior.assetId);
        }
        result.push({ assetId: prior.assetId, handle: ref.handle });
        continue;
      }
      const path = prior?.localPath ?? value;
      const companions = prior?.companions?.filter((file) => existsSync(resolve(cwd, file)));
      const asset = upsertAsset(
        cwd,
        {
          companions,
          assetId: prior?.assetId,
          kind: prior?.kind ?? assetKind(path),
          taskId: prior?.taskId ?? options.taskId,
          localPath: path,
        },
        config.web.dataRoots,
      );
      const { set } = describeFiles(db, cwd, path, config.web.dataRoots, asset.companions);
      if (asset.compositeHash !== set.compositeHash) throw new Error("资产在暂存期间发生变化");
      const key = [asset.assetId, server, set.compositeHash] as const;
      let force = options.force === true;
      for (;;) {
        signal.throwIfAborted();
        const now = Date.now();
        // One SQL statement elects the uploader, including expired-lease takeover.
        const claim = db
          .prepare(
            `INSERT INTO remote_refs(asset_id,server,composite_hash,status,owner_pid,heartbeat_at)
          VALUES(?,?,?,'staging',?,?) ON CONFLICT(asset_id,server,composite_hash) DO UPDATE SET
          status='staging',owner_pid=excluded.owner_pid,heartbeat_at=excluded.heartbeat_at,handle=NULL,expires_at=NULL
          WHERE (remote_refs.status='staging' AND coalesce(remote_refs.heartbeat_at,0) < ?)
          OR remote_refs.status='failed' OR (remote_refs.status='ready' AND
          (? OR remote_refs.expires_at <= ? OR remote_refs.handle IS NULL))`,
          )
          .run(...key, process.pid, now, now - 30000, Number(force), new Date(now).toISOString());
        force = false;
        if (!claim.changes) {
          const existing = db
            .prepare(
              "SELECT status,handle FROM remote_refs WHERE asset_id=? AND server=? AND composite_hash=?",
            )
            .get(...key);
          if (existing?.status === "ready" && existing.handle) {
            result.push({ assetId: asset.assetId, handle: String(existing.handle) });
            break;
          }
          await wait(100, undefined, { signal });
          continue;
        }
        // Fence completion by the last heartbeat as well as pid. A paused worker
        // can resume after a different process has already claimed its old lease.
        let heartbeat = now;
        const owner =
          " WHERE asset_id=? AND server=? AND composite_hash=? AND status='staging' AND owner_pid=? AND heartbeat_at=?";
        const lost = new AbortController();
        const timer = setInterval(() => {
          try {
            const next = Date.now();
            if (
              !db
                .prepare("UPDATE remote_refs SET heartbeat_at=?" + owner)
                .run(next, ...key, process.pid, heartbeat).changes
            ) {
              lost.abort(new Error("暂存租约已转移"));
            } else heartbeat = next;
          } catch (error) {
            lost.abort(error);
          }
        }, 5000);
        timer.unref();
        try {
          if (
            set.totalBytes > config.permissions.uploadConfirmBytes &&
            !(await options.confirmUpload?.(set.totalBytes, asset))
          ) {
            throw new Error("大文件上传未获确认，请父会话预暂存");
          }
          const staged = await adapter.upload(set, {
            openUpload: (path) => openAssetFd(cwd, path, config.web.dataRoots),
            signal: AbortSignal.any([signal, lost.signal]),
            onProgress: options.onProgress ?? (() => {}),
          });
          const check = describeFiles(db, cwd, path, config.web.dataRoots, companions);
          if (check.set.compositeHash !== set.compositeHash)
            throw new Error("上传期间文件已更改，请重新暂存");
          db.exec("BEGIN IMMEDIATE");
          const saved = db
            .prepare(
              "UPDATE remote_refs SET status='ready',handle=?,staged_at=?,expires_at=?,owner_pid=NULL" +
                owner,
            )
            .run(
              staged.handle,
              new Date().toISOString(),
              staged.expiresAt ?? null,
              ...key,
              process.pid,
              heartbeat,
            );
          if (!saved.changes) throw new Error("暂存租约已转移");
          if (options.taskId)
            recordTransfer(db, { taskId: options.taskId, stepId: options.stepId, bytesUp: set.totalBytes });
          db.exec("COMMIT");
          result.push({ assetId: asset.assetId, handle: staged.handle });
          break;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          db.prepare("UPDATE remote_refs SET status='failed',owner_pid=NULL" + owner).run(
            ...key,
            process.pid,
            heartbeat,
          );
          throw error;
        } finally {
          clearInterval(timer);
        }
      }
      options.onAsset?.(getAsset(cwd, asset.assetId)!);
    }
    return result;
  } finally {
    db.close();
  }
}

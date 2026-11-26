import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, realpathSync } from "node:fs";
import { copyFile, link, lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { getProjectPaths, getTaskDir, projectDirectory } from "../paths.js";
import { childStepDir } from "../registry/paths.js";
import { upsertAsset } from "../registry/index.js";
import { assetKind } from "./files.js";
import { readDownloadResume } from "./http.js";
import type { DownloadRef, TransferAdapter, XferCtx } from "./http.js";
import type { GeoAsset } from "@rspi/protocol";

async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function outputFile(directory: string, name: string): string {
  const path = join(directory, name);
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error("产物目标需要普通文件");
  return path;
}

export async function downloadArtifact(
  cwd: string,
  dirId: string,
  taskId: string | undefined,
  server: string,
  adapter: TransferAdapter,
  ref: DownloadRef,
  ctx: XferCtx,
  producedBy: NonNullable<GeoAsset["producedBy"]>,
  ttlHours?: number,
) {
  const root = realpathSync(cwd);
  const cacheDir = projectDirectory(root, relative(root, getProjectPaths(root).assetsDir));
  const step = process.env.RSPI_SUBAGENT === "1" ? childStepDir(cwd) : undefined;
  const outputs = projectDirectory(root, relative(root, join(step ?? getTaskDir(root, dirId), "artifacts")));
  const id = randomUUID();
  const partial = join(cacheDir, createHash("sha256").update(ref.url).digest("hex") + ".resume");
  const workDir = join(cacheDir, id + ".resume");
  // Claim both the partial file and its validator in a single rename.
  await rename(partial, workDir).catch(async (error) => {
    if (error.code !== "ENOENT") throw error;
    await mkdir(workDir, { mode: 0o700 });
  });
  try {
    if (!(await lstat(workDir)).isDirectory()) throw new Error("部分下载缓存需要普通目录");
    const work = outputFile(workDir, "payload");
    let bytesDown: number;
    try {
      const downloaded = await adapter.download(ref, work, ctx);
      bytesDown = downloaded.receivedBytes ?? downloaded.bytes;
    } catch (error) {
      if (await readDownloadResume(work)) {
        await rename(workDir, partial).catch((e) => {
          if (e.code !== "EEXIST" && e.code !== "ENOTEMPTY") throw e;
        });
      }
      throw error;
    }
    const hash = await fileHash(work);
    const cache = outputFile(cacheDir, hash);
    await link(work, cache).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
    const tmp = join(outputs, "." + id + ".tmp");
    await copyFile(cache, tmp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    let path = outputFile(outputs, basename(ref.name));
    try {
      try {
        await link(tmp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if ((await fileHash(path)) !== hash) {
          path = outputFile(outputs, hash + "-" + basename(ref.name));
          await link(tmp, path).catch(async (e) => {
            if (e.code !== "EEXIST") throw e;
            if ((await fileHash(path)) !== hash) throw new Error("现有产物内容与哈希不符");
          });
        }
      }
    } finally {
      await rm(tmp, { force: true });
    }
    return upsertAsset(
      cwd,
      {
        kind: assetKind(path),
        taskId,
        localPath: path,
        producedBy,
        remoteRefs: {
          [server]: {
            server,
            handle: ref.handle,
            status: "ready",
            stagedAt: new Date().toISOString(),
            downloadUrl: ref.url,
            expiresAt: ttlHours ? new Date(Date.now() + ttlHours * 3600000).toISOString() : undefined,
          },
        },
      },
      [],
      taskId ? { taskId, stepId: producedBy.stepId, bytesDown } : undefined,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

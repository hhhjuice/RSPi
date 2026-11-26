import { createHash, randomUUID } from "node:crypto";
import { rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ViewMetadata, ViewOptions } from "@rspi/geo/view";
import type { GeoAsset, Project } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, openAllowedFile } from "../files/paths.js";

const cachePath = ".pi/rspi/views-cache";
const inFlight = new Map<string, Promise<ViewMetadata>>();
const digestCache = new Map<string, Promise<string>>();
const sourceWorker = import.meta.url.endsWith(".ts");
const workerUrl = new URL(sourceWorker ? "./worker.ts" : "./views/worker.js", import.meta.url);
const maxWorkers = 2;
let activeWorkers = 0;

interface Rendered { bytes: Uint8Array; metadata: ViewMetadata; stamp: string }

function checkRunning(shutdown?: AbortSignal) {
  if (shutdown?.aborted) throw new HTTPException(503, { message: "视图服务正在关闭" });
}

function render(file: FileHandle, options: ViewOptions, shutdown?: AbortSignal) {
  checkRunning(shutdown);
  return new Promise<Rendered>((resolve, reject) => {
    const worker = new Worker(workerUrl, {
      workerData: { file, options }, transferList: [file], execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 }
    });
    const cancel = () => { void worker.terminate().catch(reject); };
    shutdown?.addEventListener("abort", cancel, { once: true });
    let replied = false;
    worker.once("message", (result: Rendered | { error: string }) => {
      replied = true;
      if ("error" in result) reject(new HTTPException(422, { message: result.error }));
      else resolve(result);
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      shutdown?.removeEventListener("abort", cancel);
      if (!replied) reject(new HTTPException(503, { message: "视图线程已退出" }));
    });
  });
}

async function readCached(root: string, dir: string, key: string): Promise<ViewMetadata | undefined> {
  try {
    const { handle, size } = await openAllowedFile(root, join(dir, key + ".json"));
    let meta: ViewMetadata;
    try {
      if (size > 4096) return;
      meta = JSON.parse(await handle.readFile("utf8"));
    } finally { await handle.close(); }
    if (!meta || !Array.isArray(meta.bbox) || !Array.isArray(meta.pixelWindow) ||
      ![meta.width, meta.height].every(n => Number.isInteger(n) && n >= 1 && n <= 2048) ||
      ![meta.bbox, meta.pixelWindow].every(a => a.length === 4 && a.every(Number.isFinite)) ||
      !["geographic", "projected", "pixel"].includes(meta.frame) || !(meta.crs === null || /^EPSG:\d+$/.test(meta.crs))) return;
    const png = await openAllowedFile(root, join(dir, key + ".png"));
    try {
      if (png.size < 8) return;
      const header = Buffer.alloc(8);
      await png.handle.read(header, 0, 8, 0);
      if (header.toString("hex") !== "89504e470d0a1a0a") return;
    } finally { await png.handle.close(); }
    const { bbox, pixelWindow, width, height, crs, frame } = meta;
    return { bbox, pixelWindow, width, height, crs, frame };
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof HTTPException && error.status === 404)) return;
    throw error;
  }
}

async function publish(dir: string, key: string, result: Rendered) {
  const temp = join(dir, key + "-" + randomUUID());
  try {
    await writeFile(temp + ".png", result.bytes, { flag: "wx", mode: 0o600 });
    await writeFile(temp + ".json", JSON.stringify(result.metadata), { flag: "wx", mode: 0o600 });
    // Publish the PNG first. Readers only treat the metadata as a completed cache entry.
    await rename(temp + ".png", join(dir, key + ".png"));
    await rename(temp + ".json", join(dir, key + ".json"));
  } finally {
    await Promise.allSettled([".png", ".json"].map(ext => unlink(temp + ext)));
  }
}

async function generate(root: string, dir: string, key: string, file: FileHandle, options: ViewOptions, stamp: string, shutdown?: AbortSignal) {
  const cached = await readCached(root, dir, key);
  if (cached) return cached;
  if (activeWorkers >= maxWorkers) throw new HTTPException(503, { message: "视图线程繁忙，请重试" });
  activeWorkers++;
  try {
    const result = await render(file, options, shutdown);
    if (result.stamp !== stamp) throw new HTTPException(409, { message: "渲染期间影像已修改，请重试" });
    if (await ensureProjectDirectory(root, cachePath) !== dir) throw new HTTPException(409, { message: "缓存目录已变化" });
    await publish(dir, key, result);
    return result.metadata;
  } finally { activeWorkers--; }
}

// Older ledger rows may have no composite hash. Reuse a verified file version across window requests.
async function fileDigest(file: FileHandle, size: bigint, version: string, shutdown?: AbortSignal) {
  const previous = digestCache.get(version);
  if (previous) return previous;
  const pending = (async () => {
    const digest = createHash("sha256");
    const bytes = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < size) {
      checkRunning(shutdown);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      if (!bytesRead) throw new HTTPException(409, { message: "读取时影像已修改" });
      digest.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return digest.digest("hex");
  })();
  if (digestCache.size >= 128) digestCache.delete(digestCache.keys().next().value!);
  digestCache.set(version, pending);
  try { return await pending; }
  catch (error) {
    if (digestCache.get(version) === pending) digestCache.delete(version);
    throw error;
  }
}

export async function cachedView(project: Project, asset: GeoAsset, options: ViewOptions, dataRoots: readonly string[], shutdown?: AbortSignal) {
  checkRunning(shutdown);
  if (!asset.localPath) throw new HTTPException(404, { message: "没有本地影像" });
  const { handle } = await openAllowedFile(project.rootPath, asset.localPath, dataRoots);
  try {
    const info = await handle.stat({ bigint: true });
    const stamp = [info.size, info.mtimeNs, info.ctimeNs].join("/");
    const hash = asset.compositeHash ?? await fileDigest(handle, info.size, [info.dev, info.ino, stamp].join("/"), shutdown);
    const dir = await ensureProjectDirectory(project.rootPath, cachePath);
    const key = createHash("sha256").update(JSON.stringify([2, hash, stamp, options])).digest("hex");
    const path = join(dir, key);
    let pending = inFlight.get(path);
    if (!pending) {
      pending = generate(project.rootPath, dir, key, handle, options, stamp, shutdown).finally(() => inFlight.delete(path));
      inFlight.set(path, pending);
    }
    const metadata = await pending;
    return { ...metadata, url: `/api/files/${encodeURIComponent(project.id)}/${cachePath}/${key}.png` };
  } finally { await handle.close(); }
}

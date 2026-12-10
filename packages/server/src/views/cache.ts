import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rename, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ViewMetadata, ViewOptions } from "@rspi/geo/view";
import type { GeoAsset, Project } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, openAllowedFile, resolveAllowedFile } from "../files/paths.js";

const CACHE_PATH = ".pi/rspi/views-cache", MAX_WORKERS = 2, MAX_QUEUE = 64, MEM_LRU = 64, DISK_LRU = 128;
const MAX_CACHED_PNG_BYTES = 16 * 1024 * 1024, MEM_LRU_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_JSON_RE = /^[0-9a-f]{64}\.json$/;
const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./views/worker.js", import.meta.url);
interface Rendered { id?: number; bytes: Uint8Array; metadata: ViewMetadata; stamp: string }
interface CacheEntry { meta: ViewMetadata; bytes: Uint8Array; key: string; jSig: string; pSig: string }
interface Job { id: number; file: FileHandle; options: ViewOptions; shutdown?: AbortSignal; resolve: (r: Rendered) => void; reject: (e: unknown) => void; cancel?: () => void }
interface Slot { worker: Worker; job?: Job }

const inFlight = new Map<string, Promise<ViewMetadata>>(), memLru = new Map<string, CacheEntry>(), slots: Slot[] = [], queue: Job[] = [];
let nextId = 0, memLruBytes = 0, shuttingDown = false;

const sigOf = (p: string) => lstat(p, { bigint: true }).then((s) => (s.isSymbolicLink() ? "" : `${s.ino}:${s.mtimeNs}:${s.size}`)).catch(() => "");
function deleteLru(key: string) {
  const prev = memLru.get(key);
  if (!prev) return;
  memLru.delete(key);
  memLruBytes -= prev.bytes.byteLength;
}
function lru(key: string, entry?: CacheEntry) {
  if (entry) {
    deleteLru(key);
    if (entry.bytes.byteLength > MAX_CACHED_PNG_BYTES || entry.bytes.byteLength > MEM_LRU_MAX_BYTES) return entry;
    memLru.set(key, entry);
    memLruBytes += entry.bytes.byteLength;
    while (memLru.size > MEM_LRU || memLruBytes > MEM_LRU_MAX_BYTES) {
      const oldest = memLru.keys().next().value;
      if (oldest === undefined) break;
      deleteLru(oldest);
    }
    return entry;
  }
  const hit = memLru.get(key); if (hit) { memLru.delete(key); memLru.set(key, hit); } return hit;
}
export async function getCachedViewPng(canonicalPng: string) {
  const pathKey = canonicalPng.replace(/\.png$/, ""), hit = lru(pathKey);
  if (!hit || await sigOf(canonicalPng) !== hit.pSig) { if (hit) deleteLru(pathKey); return; }
  return { bytes: hit.bytes, etag: `"${hit.key}"` };
}

function failJob(job: Job, err: unknown, closeFile = true) {
  if (job.cancel) job.shutdown?.removeEventListener("abort", job.cancel);
  if (closeFile) void job.file.close().catch(() => {});
  job.reject(err);
}

function dropSlot(slot: Slot, err?: unknown) {
  const i = slots.indexOf(slot); if (i >= 0) slots.splice(i, 1);
  const job = slot.job; slot.job = undefined;
  if (job) failJob(job, err ?? new HTTPException(503, { message: "视图线程已退出" }), false);
  pump();
}

function pump() {
  if (shuttingDown) return;
  while (queue.length) {
    let slot = slots.find((s) => !s.job);
    if (!slot) {
      if (slots.length >= MAX_WORKERS) return;
      let worker: Worker;
      try {
        worker = new Worker(WORKER_URL, { workerData: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192 } });
      } catch (err) {
        failJob(queue.shift()!, err);
        continue;
      }
      slot = { worker }; const sRef = slot;
      worker.on("message", (res: Rendered | { error: string }) => {
        const job = sRef.job; sRef.job = undefined;
        if (job) { if (job.cancel) job.shutdown?.removeEventListener("abort", job.cancel); if ("error" in res) job.reject(new HTTPException(422, { message: res.error })); else job.resolve(res); }
        pump();
        if (!sRef.job) worker.unref?.();
      });
      worker.once("error", (e) => dropSlot(sRef, e)); worker.once("exit", () => dropSlot(sRef)); worker.unref?.(); slots.push(slot);
    }
    const job = queue.shift()!;
    if (job.shutdown?.aborted) { failJob(job, new HTTPException(503, { message: "视图服务正在关闭" })); continue; }
    slot.job = job; const active = slot; slot.worker.ref?.();
    if (job.shutdown) { if (job.cancel) job.shutdown.removeEventListener("abort", job.cancel); job.cancel = () => { void active.worker.terminate().catch(() => {}); }; job.shutdown.addEventListener("abort", job.cancel, { once: true }); }
    try {
      slot.worker.postMessage({ id: job.id, file: job.file, options: job.options }, [job.file]);
    } catch (err) {
      slot.job = undefined;
      const idx = slots.indexOf(slot); if (idx >= 0) slots.splice(idx, 1);
      failJob(job, err);
      void slot.worker.terminate().catch(() => {});
    }
  }
}

function enqueueRender(file: FileHandle, options: ViewOptions, shutdown?: AbortSignal) {
  if (shuttingDown || shutdown?.aborted) throw new HTTPException(503, { message: "视图服务正在关闭" });
  if (queue.length >= MAX_QUEUE) throw new HTTPException(503, { message: "视图队列繁忙，请重试" });
  return new Promise<Rendered>((resolve, reject) => {
    const job: Job = { id: ++nextId, file, options, shutdown, resolve, reject };
    if (shutdown) { job.cancel = () => { const i = queue.indexOf(job); if (i >= 0) { queue.splice(i, 1); failJob(job, new HTTPException(503, { message: "视图服务正在关闭" })); } }; shutdown.addEventListener("abort", job.cancel, { once: true }); }
    queue.push(job); pump();
  });
}

async function readCached(root: string, dir: string, key: string): Promise<ViewMetadata | undefined> {
  const base = join(dir, key), mem = lru(base);
  if (mem) {
    const [jSig, pSig] = await Promise.all([sigOf(base + ".json"), sigOf(base + ".png")]);
    if (jSig && jSig === mem.jSig && pSig === mem.pSig) return mem.meta;
    deleteLru(base);
  }
  try {
    const { handle, size } = await openAllowedFile(root, base + ".json"); let meta: ViewMetadata;
    try { if (size > 4096) return; meta = JSON.parse(await handle.readFile("utf8")); } finally { await handle.close(); }
    if (!meta || !Array.isArray(meta.bbox) || !Array.isArray(meta.pixelWindow) || ![meta.width, meta.height].every((n) => Number.isInteger(n) && n >= 1 && n <= 2048) ||
      ![meta.bbox, meta.pixelWindow].every((a) => a.length === 4 && a.every(Number.isFinite)) || !["geographic", "projected", "pixel"].includes(meta.frame) || !(meta.crs === null || /^EPSG:\d+$/.test(meta.crs))) return;
    const png = await openAllowedFile(root, base + ".png"); let bytes: Uint8Array;
    try {
      if (png.size < 8 || png.size > MAX_CACHED_PNG_BYTES) return;
      const header = Buffer.alloc(8);
      const { bytesRead } = await png.handle.read(header, 0, 8, 0);
      if (bytesRead < 8 || header.toString("hex") !== "89504e470d0a1a0a") return;
      bytes = new Uint8Array(await png.handle.readFile());
      if (bytes.byteLength < 8 || bytes.byteLength > MAX_CACHED_PNG_BYTES || Buffer.from(bytes.subarray(0, 8)).toString("hex") !== "89504e470d0a1a0a") return;
      if (bytes.byteLength >= 24 && Buffer.from(bytes.subarray(12, 16)).toString("ascii") === "IHDR") {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (dv.getUint32(16) !== meta.width || dv.getUint32(20) !== meta.height) return;
      }
    } finally { await png.handle.close(); }
    const clean: ViewMetadata = { bbox: meta.bbox, pixelWindow: meta.pixelWindow, width: meta.width, height: meta.height, crs: meta.crs, frame: meta.frame };
    lru(base, { meta: clean, bytes, key, jSig: await sigOf(base + ".json"), pSig: await sigOf(base + ".png") }); return clean;
  } catch (e) { if (e instanceof SyntaxError || (e instanceof HTTPException && e.status === 404)) return; throw e; }
}

async function publish(dir: string, key: string, res: Rendered) {
  const tmp = join(dir, `${key}-${randomUUID()}`), base = join(dir, key);
  try {
    await writeFile(tmp + ".png", res.bytes, { flag: "wx", mode: 0o600 }); await writeFile(tmp + ".json", JSON.stringify(res.metadata), { flag: "wx", mode: 0o600 });
    await rename(tmp + ".png", base + ".png"); await rename(tmp + ".json", base + ".json");
    lru(base, { meta: res.metadata, bytes: res.bytes, key, jSig: await sigOf(base + ".json"), pSig: await sigOf(base + ".png") });
    const files = (await readdir(dir).catch(() => [])).filter((f) => CACHE_JSON_RE.test(f));
    if (files.length > DISK_LRU) {
      const curJson = key + ".json";
      const items = (await Promise.all(files.map(async (f) => {
        const st = await lstat(join(dir, f)).catch(() => undefined);
        return st && !st.isSymbolicLink() && st.isFile() ? { f, m: st.mtimeMs } : undefined;
      }))).filter((x): x is { f: string; m: number } => Boolean(x))
        .sort((a, b) => (a.m - b.m) || (a.f === curJson ? 1 : b.f === curJson ? -1 : 0));
      if (items.length > DISK_LRU) {
        void Promise.allSettled(items.slice(0, items.length - DISK_LRU).flatMap(({ f }) =>
          [join(dir, f), join(dir, f.slice(0, -5) + ".png")].map(async (p) => {
            const st = await lstat(p).catch(() => undefined);
            if (st && !st.isSymbolicLink() && st.isFile()) await unlink(p);
          }),
        ));
      }
    }
  } finally { await Promise.allSettled([".png", ".json"].map((ext) => unlink(tmp + ext))); }
}

export async function cachedView(project: Project, asset: Pick<GeoAsset, "localPath" | "compositeHash">, options: ViewOptions, dataRoots: readonly string[], shutdown?: AbortSignal) {
  if (shuttingDown || shutdown?.aborted) throw new HTTPException(503, { message: "视图服务正在关闭" });
  if (!asset.localPath) throw new HTTPException(404, { message: "没有本地影像" });
  const canonical = await resolveAllowedFile(project.rootPath, asset.localPath, dataRoots), info = await lstat(canonical, { bigint: true });
  if (!info.isFile()) throw new HTTPException(404, { message: "Expected a regular file" });
  const stamp = `${info.size}/${info.mtimeNs}/${info.ctimeNs}`, key = createHash("sha256").update(JSON.stringify([4, [String(info.dev), String(info.ino), ...(asset.compositeHash ? [asset.compositeHash] : [])], stamp, options])).digest("hex");
  const flightKey = `${project.rootPath}\0${key}`; let pending = inFlight.get(flightKey);
  if (!pending) {
    pending = (async () => {
      const dir = await ensureProjectDirectory(project.rootPath, CACHE_PATH), cached = await readCached(project.rootPath, dir, key);
      if (cached) return cached;
      const { handle } = await openAllowedFile(project.rootPath, asset.localPath!, dataRoots); let transferred = false;
      try {
        const op = await handle.stat({ bigint: true });
        if (op.dev !== info.dev || op.ino !== info.ino || `${op.size}/${op.mtimeNs}/${op.ctimeNs}` !== stamp) throw new HTTPException(409, { message: "渲染期间影像已修改，请重试" });
        const p = enqueueRender(handle, options, shutdown); transferred = true; const result = await p;
        if (result.stamp !== stamp) throw new HTTPException(409, { message: "渲染期间影像已修改，请重试" });
        const currentDir = await ensureProjectDirectory(project.rootPath, CACHE_PATH).catch((e: unknown) => {
          if (e instanceof HTTPException && e.status === 403) throw new HTTPException(409, { message: "缓存目录已变化" });
          throw e;
        });
        if (currentDir !== dir) throw new HTTPException(409, { message: "缓存目录已变化" });
        await publish(dir, key, result); return result.metadata;
      } finally { if (!transferred) await handle.close(); }
    })().finally(() => inFlight.delete(flightKey));
    inFlight.set(flightKey, pending);
  }
  return { ...(await pending), url: `/api/files/${encodeURIComponent(project.id)}/${CACHE_PATH}/${key}.png` };
}

export async function shutdownViewWorkers() {
  shuttingDown = true;
  try {
    for (const job of queue.splice(0)) failJob(job, new HTTPException(503, { message: "视图服务正在关闭" }));
    const active = slots.splice(0);
    await Promise.allSettled(active.map((s) => {
      const job = s.job; s.job = undefined;
      if (job) failJob(job, new HTTPException(503, { message: "视图服务正在关闭" }), false);
      return s.worker.terminate();
    }));
    memLru.clear();
    memLruBytes = 0;
  } finally {
    shuttingDown = false;
  }
}

import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeoAsset, Project } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureProjectDirectory } from "../files/paths.js";

type JobMsg = { id: number; file: { close: () => Promise<void> }; options: unknown };
type Behavior = (emit: (e: string, p?: unknown) => void, msg: JobMsg, worker: FakeWorker) => void;
const state = { behaviors: [] as Behavior[], instances: [] as FakeWorker[], jobs: 0, throwOnConstruct: 0, throwOnPostMessage: 0 };

class FakeWorker extends EventEmitter {
  terminated = false;
  activeFile?: { close: () => Promise<void> };
  constructor() {
    super();
    if (state.throwOnConstruct > 0) { state.throwOnConstruct--; throw new Error("worker init boom"); }
    state.instances.push(this);
  }
  unref() {}
  postMessage(msg: JobMsg) {
    if (state.throwOnPostMessage > 0) { state.throwOnPostMessage--; throw new Error("postMessage boom"); }
    state.jobs++; this.activeFile = msg.file;
    const fn = state.behaviors.shift();
    if (fn) queueMicrotask(() => fn((e, p) => this.emit(e, p), msg, this));
  }
  async terminate() {
    this.terminated = true;
    await this.activeFile?.close().catch(() => {});
    this.emit("exit", 0);
    return 0;
  }
}

vi.mock("node:worker_threads", () => ({ Worker: FakeWorker }));
const { cachedView, getCachedViewPng, shutdownViewWorkers } = await import("./cache.js");

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const META = { bbox: [0, 0, 2, 1] as [number, number, number, number], pixelWindow: [0, 0, 2, 1] as [number, number, number, number], width: 2, height: 1, crs: null, frame: "pixel" as const };
const renderOk = (target: string, before?: () => Promise<void>): Behavior => (emit, { id, file }) => {
  void (async () => {
    await file.close();
    const st = await stat(target, { bigint: true });
    await before?.();
    emit("message", { id, bytes: PNG, metadata: META, stamp: `${st.size}/${st.mtimeNs}/${st.ctimeNs}` });
  })();
};

let root: string, project: Project;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "rspi-view-cache-")));
  project = { id: "p1", name: "proj", rootPath: root };
  state.behaviors.length = 0; state.instances.length = 0; state.jobs = 0; state.throwOnConstruct = 0; state.throwOnPostMessage = 0;
});
afterEach(async () => { await shutdownViewWorkers(); await rm(root, { recursive: true, force: true }); });

describe("views/cache persistent 2-worker pool, FIFO queue, conflicts, and LRU", () => {
  it("queues 6 concurrent renders on persistent 2-worker pool with 0% 503 and reuses workers", async () => {
    const f = join(root, "img.tif"); await writeFile(f, "raster");
    const asset: GeoAsset = { assetId: "a1", kind: "raster", localPath: "img.tif", compositeHash: "h1" };
    const gates: Array<() => void> = [];
    for (let i = 0; i < 6; i++) {
      state.behaviors.push((emit, msg) => {
        if (i < 2) gates.push(() => renderOk(f)(emit, msg, state.instances[0]));
        else renderOk(f)(emit, msg, state.instances[0]);
      });
    }
    const pending = [10, 20, 30, 40, 50, 60].map((maxSize) => cachedView(project, asset, { mode: "overview", maxSize }, []));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(state.instances).toHaveLength(2);
    gates.forEach((fn) => fn());
    const results = await Promise.all(pending);
    expect(results).toHaveLength(6);
    expect(state.instances).toHaveLength(2);
    expect(state.jobs).toBe(6);
  });

  it("terminates active worker on shutdown and recovers slot cleanly", async () => {
    const f = join(root, "img.tif"); await writeFile(f, "raster");
    const ac = new AbortController();
    state.behaviors.push(() => {});
    const pending = cachedView(project, { localPath: "img.tif", compositeHash: "h2" }, { mode: "overview", maxSize: 11 }, [], ac.signal);
    await vi.waitFor(() => expect(state.instances).toHaveLength(1));
    ac.abort();
    await expect(pending).rejects.toMatchObject({ status: 503 });
    expect(state.instances[0].terminated).toBe(true);
    state.behaviors.push(renderOk(f));
    await expect(cachedView(project, { localPath: "img.tif", compositeHash: "h2" }, { mode: "overview", maxSize: 12 }, [])).resolves.toMatchObject({ width: 2 });
  });

  it("returns 409 when source stamp or cache directory changes during render", async () => {
    const f = join(root, "img.tif"); await writeFile(f, "raster");
    state.behaviors.push((emit, { id, file }) => { void file.close().then(() => emit("message", { id, bytes: PNG, metadata: META, stamp: "changed/stamp" })); });
    await expect(cachedView(project, { localPath: "img.tif", compositeHash: "h3" }, { mode: "overview", maxSize: 13 }, [])).rejects.toMatchObject({ status: 409 });

    state.behaviors.push(renderOk(f, async () => {
      const cacheDir = join(root, ".pi/rspi/views-cache"), altDir = join(root, ".pi/rspi/views-cache-alt");
      await mkdir(altDir, { recursive: true }); await rm(cacheDir, { recursive: true, force: true }); await symlink(altDir, cacheDir);
    }));
    await expect(cachedView(project, { localPath: "img.tif", compositeHash: "h3" }, { mode: "overview", maxSize: 14 }, [])).rejects.toMatchObject({ status: 409 });
  });

  it("invalidates unhashed file cache on change and binds cache identity to dev/ino", async () => {
    const f1 = join(root, "scene-a.tif"), f2 = join(root, "scene-b.tif");
    await writeFile(f1, "same-bytes"); await writeFile(f2, "same-bytes");
    const sameTime = new Date(Date.now() - 5_000);
    await utimes(f1, sameTime, sameTime); await utimes(f2, sameTime, sameTime);

    state.behaviors.push(renderOk(f1));
    const first = await cachedView(project, { localPath: "scene-a.tif" }, { mode: "overview", maxSize: 15 }, []);
    expect(await cachedView(project, { localPath: "scene-a.tif" }, { mode: "overview", maxSize: 15 }, [])).toEqual(first);
    expect(state.jobs).toBe(1);

    await writeFile(f1, "updated-bytes");
    const bumped = new Date(Date.now() + 10_000); await utimes(f1, bumped, bumped);
    state.behaviors.push(renderOk(f1));
    const updated = await cachedView(project, { localPath: "scene-a.tif" }, { mode: "overview", maxSize: 15 }, []);
    expect(updated.url).not.toBe(first.url);

    state.behaviors.push(renderOk(f1), renderOk(f2));
    const a = await cachedView(project, { localPath: "scene-a.tif", compositeHash: "shared" }, { mode: "overview", maxSize: 16 }, []);
    const b = await cachedView(project, { localPath: "scene-b.tif", compositeHash: "shared" }, { mode: "overview", maxSize: 16 }, []);
    expect(a.url).not.toBe(b.url);
  });

  it("bounds memory and disk view cache via LRU eviction", async () => {
    const f = join(root, "lru.tif"); await writeFile(f, "raster");
    const urls: string[] = [];
    for (let i = 1; i <= 132; i++) {
      state.behaviors.push(renderOk(f));
      urls.push((await cachedView(project, { localPath: "lru.tif" }, { mode: "overview", maxSize: i }, [])).url);
    }
    const cacheDir = join(root, ".pi/rspi/views-cache");
    await vi.waitFor(async () => expect((await readdir(cacheDir)).filter((n) => n.endsWith(".json")).length).toBeLessThanOrEqual(128));
    const firstPng = join(cacheDir, urls[0].split("/").at(-1)!), lastPng = join(cacheDir, urls.at(-1)!.split("/").at(-1)!);
    expect(await getCachedViewPng(firstPng)).toBeUndefined();
    expect(await getCachedViewPng(lastPng)).toMatchObject({ etag: expect.stringMatching(/^"[0-9a-f]{64}"$/) });
  });

  it("rejects in-project symlinks on cache directory with 403 and preserves target files", async () => {
    const f = join(root, "img.tif"); await writeFile(f, "raster");
    const other = join(root, "user-folder"), piRspi = join(root, ".pi/rspi");
    await mkdir(other, { recursive: true }); await mkdir(piRspi, { recursive: true });
    await writeFile(join(other, "keep.json"), '{"keep":true}');
    await writeFile(join(other, "keep.png"), PNG);
    await symlink(other, join(piRspi, "views-cache"));

    await expect(ensureProjectDirectory(root, ".pi/rspi/views-cache")).rejects.toMatchObject({ status: 403 });
    await expect(cachedView(project, { localPath: "img.tif" }, { mode: "overview", maxSize: 20 }, [])).rejects.toMatchObject({ status: 403 });
    expect(await readFile(join(other, "keep.json"), "utf8")).toBe('{"keep":true}');
    expect(await readFile(join(other, "keep.png"))).toEqual(Buffer.from(PNG));
  });

  it("disk LRU cleanup only removes 64-hex non-symlink cache entries and preserves custom/temp/symlinked files", async () => {
    const f = join(root, "clean.tif"); await writeFile(f, "raster");
    const cacheDir = join(root, ".pi/rspi/views-cache");
    await mkdir(cacheDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);
    await writeFile(join(cacheDir, "custom.json"), '{"custom":1}');
    await writeFile(join(cacheDir, "custom.png"), PNG);
    await utimes(join(cacheDir, "custom.json"), oldTime, oldTime);
    const tmpName = `${"a".repeat(64)}-00000000-0000-4000-8000-000000000000.json`;
    await writeFile(join(cacheDir, tmpName), '{"tmp":1}');
    await utimes(join(cacheDir, tmpName), oldTime, oldTime);
    const linkTarget = join(root, "protected.json");
    await writeFile(linkTarget, '{"protected":true}');
    await symlink(linkTarget, join(cacheDir, `${"b".repeat(64)}.json`));

    for (let i = 0; i < 130; i++) {
      const hex = i.toString(16).padStart(64, "0");
      await writeFile(join(cacheDir, `${hex}.json`), JSON.stringify(META));
      await writeFile(join(cacheDir, `${hex}.png`), PNG);
      const t = new Date(Date.now() - (200 - i) * 1000);
      await utimes(join(cacheDir, `${hex}.json`), t, t);
    }
    state.behaviors.push(renderOk(f));
    await cachedView(project, { localPath: "clean.tif" }, { mode: "overview", maxSize: 33 }, []);
    await vi.waitFor(async () => {
      const hexJsons = (await readdir(cacheDir)).filter((n) => /^[0-9a-f]{64}\.json$/.test(n) && n !== `${"b".repeat(64)}.json`);
      expect(hexJsons.length).toBeLessThanOrEqual(128);
    });
    expect(await readFile(join(cacheDir, "custom.json"), "utf8")).toBe('{"custom":1}');
    expect(await readFile(join(cacheDir, "custom.png"))).toEqual(Buffer.from(PNG));
    expect(await readFile(join(cacheDir, tmpName), "utf8")).toBe('{"tmp":1}');
    expect(await readFile(linkTarget, "utf8")).toBe('{"protected":true}');
  });

  it("rejects oversized cold-read PNGs and evicts memLru when total bytes exceed 64 MiB", async () => {
    const f = join(root, "big.tif"); await writeFile(f, "raster");
    state.behaviors.push(renderOk(f));
    const res = await cachedView(project, { localPath: "big.tif" }, { mode: "overview", maxSize: 40 }, []);
    await shutdownViewWorkers(); // force cold disk read
    const pngPath = join(root, ".pi/rspi/views-cache", res.url.split("/").at(-1)!);
    const huge = Buffer.alloc(16 * 1024 * 1024 + 16);
    Buffer.from(PNG).copy(huge);
    await writeFile(pngPath, huge);
    state.behaviors.push(renderOk(f));
    await cachedView(project, { localPath: "big.tif" }, { mode: "overview", maxSize: 40 }, []);
    expect(state.jobs).toBe(2);

    // 5 x 15 MiB = 75 MiB > 64 MiB MEM_LRU_MAX_BYTES -> oldest evicted from memLru
    const fifteenMiB = new Uint8Array(15 * 1024 * 1024);
    fifteenMiB.set(PNG);
    const renderBig = (target: string): Behavior => (emit, { id, file }) => {
      void (async () => {
        await file.close();
        const st = await stat(target, { bigint: true });
        emit("message", { id, bytes: fifteenMiB.slice(), metadata: META, stamp: `${st.size}/${st.mtimeNs}/${st.ctimeNs}` });
      })();
    };
    const urls: string[] = [];
    for (let i = 1; i <= 5; i++) {
      state.behaviors.push(renderBig(f));
      urls.push((await cachedView(project, { localPath: "big.tif" }, { mode: "overview", maxSize: 100 + i }, [])).url);
    }
    const cacheDir = join(root, ".pi/rspi/views-cache");
    expect(await getCachedViewPng(join(cacheDir, urls[0].split("/").at(-1)!))).toBeUndefined();
    expect(await getCachedViewPng(join(cacheDir, urls[4].split("/").at(-1)!))).toBeDefined();
  });

  it("handles synchronous Worker/postMessage errors without leaking slots and drains queue without resurrecting workers on shutdown", async () => {
    const f = join(root, "pool.tif"); await writeFile(f, "raster");
    state.throwOnConstruct = 1;
    await expect(cachedView(project, { localPath: "pool.tif" }, { mode: "overview", maxSize: 51 }, [])).rejects.toThrow("worker init boom");
    state.throwOnPostMessage = 1;
    await expect(cachedView(project, { localPath: "pool.tif" }, { mode: "overview", maxSize: 52 }, [])).rejects.toThrow("postMessage boom");
    expect(state.instances.every((w) => w.terminated)).toBe(true);
    state.behaviors.push(renderOk(f));
    await expect(cachedView(project, { localPath: "pool.tif" }, { mode: "overview", maxSize: 53 }, [])).resolves.toMatchObject({ width: 2 });

    await shutdownViewWorkers();
    state.instances.length = 0; state.behaviors.length = 0;
    for (let i = 0; i < 5; i++) state.behaviors.push(() => {});
    const pending = [61, 62, 63, 64, 65].map((maxSize) => cachedView(project, { localPath: "pool.tif" }, { mode: "overview", maxSize }, []));
    const settledP = Promise.allSettled(pending);
    await vi.waitFor(() => expect(state.instances).toHaveLength(2));
    await shutdownViewWorkers();
    const settled = await settledP;
    expect(settled.every((r) => r.status === "rejected" && (r.reason as { status?: number })?.status === 503)).toBe(true);
    expect(state.instances).toHaveLength(2);
    state.behaviors.length = 0;
    state.behaviors.push(renderOk(f));
    await expect(cachedView(project, { localPath: "pool.tif" }, { mode: "overview", maxSize: 66 }, [])).resolves.toMatchObject({ width: 2 });
  });
});

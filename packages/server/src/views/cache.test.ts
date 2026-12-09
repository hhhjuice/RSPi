import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeoAsset, Project } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type JobMsg = { id: number; file: { close: () => Promise<void> }; options: unknown };
type Behavior = (emit: (e: string, p?: unknown) => void, msg: JobMsg, worker: FakeWorker) => void;
const state = { behaviors: [] as Behavior[], instances: [] as FakeWorker[], jobs: 0 };

class FakeWorker extends EventEmitter {
  terminated = false;
  activeFile?: { close: () => Promise<void> };
  constructor() { super(); state.instances.push(this); }
  unref() {}
  postMessage(msg: JobMsg) {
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
  state.behaviors.length = 0; state.instances.length = 0; state.jobs = 0;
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
});

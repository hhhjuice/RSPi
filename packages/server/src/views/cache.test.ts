import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeoAsset, Project } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workerState = {
  behaviors: [] as Array<(emit: (event: string, payload?: unknown) => void, file: { close: () => Promise<void> }, worker: FakeWorker) => void>,
  instances: [] as FakeWorker[],
};

class FakeWorker extends EventEmitter {
  terminated = false;
  constructor(_url: URL, public readonly data: { workerData: { file: { close: () => Promise<void> }; options: unknown } }) {
    super();
    workerState.instances.push(this);
    const behavior = workerState.behaviors.shift();
    if (behavior) {
      queueMicrotask(() => behavior((e, p) => this.emit(e, p), data.workerData.file, this));
    }
  }
  async terminate() {
    this.terminated = true;
    await this.data.workerData.file.close().catch(() => {});
    this.emit("exit", 0);
    return 0;
  }
}

vi.mock("node:worker_threads", () => ({ Worker: FakeWorker }));

const { cachedView } = await import("./cache.js");

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const META = {
  bbox: [0, 0, 2, 1] as [number, number, number, number],
  pixelWindow: [0, 0, 2, 1] as [number, number, number, number],
  width: 2,
  height: 1,
  crs: null,
  frame: "pixel" as const,
};

let root: string;
let project: Project;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rspi-view-cache-"));
  project = { id: "p1", name: "proj", rootPath: root };
  workerState.behaviors.length = 0;
  workerState.instances.length = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("views/cache concurrency, shutdown, conflicts, and file version key", () => {
  it("enforces maxWorkers=2 (503 on 3rd concurrent request) and releases slots afterward", async () => {
    await writeFile(join(root, "img.tif"), "raster-data");
    const asset: GeoAsset = {
      assetId: "a1",
      kind: "raster",
      localPath: "img.tif",
      compositeHash: "h1",
    };

    const releases: Array<() => Promise<void>> = [];
    for (let i = 0; i < 2; i++) {
      workerState.behaviors.push((emit, file) => {
        releases.push(async () => {
          const stat = await file.close().then(async () => {
            const { stat: fsStat } = await import("node:fs/promises");
            return fsStat(join(root, "img.tif"), { bigint: true });
          });
          emit("message", {
            bytes: PNG_BYTES,
            metadata: META,
            stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
          });
          emit("exit", 0);
        });
      });
    }
    workerState.behaviors.push((emit, file) => {
      void (async () => {
        await file.close();
        const { stat: fsStat } = await import("node:fs/promises");
        const stat = await fsStat(join(root, "img.tif"), { bigint: true });
        emit("message", {
          bytes: PNG_BYTES,
          metadata: META,
          stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
        });
        emit("exit", 0);
      })();
    });

    const p1 = cachedView(project, asset, { mode: "overview", maxSize: 10 }, []);
    const p2 = cachedView(project, asset, { mode: "overview", maxSize: 20 }, []);
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    await expect(
      cachedView(project, asset, { mode: "overview", maxSize: 30 }, []),
    ).rejects.toMatchObject({ status: 503 });

    await Promise.all(releases.map((fn) => fn()));
    await expect(Promise.all([p1, p2])).resolves.toHaveLength(2);

    // 槽位释放后第 4 个不同请求可成功完成
    await expect(
      cachedView(project, asset, { mode: "overview", maxSize: 40 }, []),
    ).resolves.toMatchObject({ width: 2, height: 1 });
  });

  it("terminates active worker on shutdown and releases worker slot", async () => {
    await writeFile(join(root, "img.tif"), "raster-data");
    const asset: GeoAsset = {
      assetId: "a1",
      kind: "raster",
      localPath: "img.tif",
      compositeHash: "h2",
    };

    const ac = new AbortController();
    workerState.behaviors.push(() => {
      // keep worker hanging until shutdown aborts
    });
    const pending = cachedView(project, asset, { mode: "overview", maxSize: 11 }, [], ac.signal);
    await vi.waitFor(() => expect(workerState.instances).toHaveLength(1));
    ac.abort();
    await expect(pending).rejects.toMatchObject({ status: 503 });
    expect(workerState.instances[0].terminated).toBe(true);

    // shutdown 后新渲染（使用未中止信号）不会因 activeWorkers 泄漏而被卡死
    workerState.behaviors.push((emit, file) => {
      void (async () => {
        await file.close();
        const { stat: fsStat } = await import("node:fs/promises");
        const stat = await fsStat(join(root, "img.tif"), { bigint: true });
        emit("message", {
          bytes: PNG_BYTES,
          metadata: META,
          stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
        });
        emit("exit", 0);
      })();
    });
    await expect(
      cachedView(project, asset, { mode: "overview", maxSize: 12 }, []),
    ).resolves.toMatchObject({ width: 2 });
  });

  it("returns 409 when source file stamp or cache directory changes during render", async () => {
    await writeFile(join(root, "img.tif"), "raster-data");
    const asset: GeoAsset = {
      assetId: "a1",
      kind: "raster",
      localPath: "img.tif",
      compositeHash: "h3",
    };

    // 1. 源图时间戳/stamp 失配 -> 409
    workerState.behaviors.push((emit, file) => {
      void file.close().then(() => {
        emit("message", { bytes: PNG_BYTES, metadata: META, stamp: "changed/stamp" });
        emit("exit", 0);
      });
    });
    await expect(
      cachedView(project, asset, { mode: "overview", maxSize: 13 }, []),
    ).rejects.toMatchObject({ status: 409 });

    // 2. 缓存目录被替换为项目内另一目录（realpath 变化） -> 409
    workerState.behaviors.push((emit, file) => {
      void (async () => {
        await file.close();
        const { stat: fsStat } = await import("node:fs/promises");
        const stat = await fsStat(join(root, "img.tif"), { bigint: true });
        const cacheDir = join(root, ".pi/rspi/views-cache");
        const altDir = join(root, ".pi/rspi/views-cache-alt");
        await mkdir(altDir, { recursive: true });
        await rm(cacheDir, { recursive: true, force: true });
        await symlink(altDir, cacheDir);
        emit("message", {
          bytes: PNG_BYTES,
          metadata: META,
          stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
        });
        emit("exit", 0);
      })();
    });
    await expect(
      cachedView(project, asset, { mode: "overview", maxSize: 14 }, []),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("keys unhashed files by file version stamp and invalidates cache when the file changes", async () => {
    const f = join(root, "scene.tif");
    await writeFile(f, "v1-raster-bytes");
    const enqueueRender = () => {
      workerState.behaviors.push((emit, file) => {
        void (async () => {
          await file.close();
          const { stat: fsStat } = await import("node:fs/promises");
          const stat = await fsStat(f, { bigint: true });
          emit("message", {
            bytes: PNG_BYTES,
            metadata: META,
            stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
          });
          emit("exit", 0);
        })();
      });
    };

    enqueueRender();
    const first = await cachedView(project, { localPath: "scene.tif" }, { mode: "overview", maxSize: 15 }, []);
    expect(first.width).toBe(2);
    expect(workerState.instances).toHaveLength(1);

    // 同一文件版本命中磁盘缓存，不再启动新 worker
    const cached = await cachedView(project, { localPath: "scene.tif" }, { mode: "overview", maxSize: 15 }, []);
    expect(cached).toEqual(first);
    expect(workerState.instances).toHaveLength(1);

    // 文件修改后版本标识变化，触发重新渲染并返回新缓存 URL
    await writeFile(f, "v2-updated-raster-bytes");
    const bumped = new Date(Date.now() + 10_000);
    await utimes(f, bumped, bumped);
    enqueueRender();
    const updated = await cachedView(project, { localPath: "scene.tif" }, { mode: "overview", maxSize: 15 }, []);
    expect(updated.url).not.toBe(first.url);
    expect(workerState.instances).toHaveLength(2);
  });

  it("binds cache identity to file dev/ino even when two distinct files share the same compositeHash", async () => {
    const f1 = join(root, "scene-a.tif");
    const f2 = join(root, "scene-b.tif");
    await writeFile(f1, "same-bytes");
    await writeFile(f2, "same-bytes");
    const sameTime = new Date(Date.now() - 5_000);
    await utimes(f1, sameTime, sameTime);
    await utimes(f2, sameTime, sameTime);

    const enqueueFor = (target: string) => {
      workerState.behaviors.push((emit, file) => {
        void (async () => {
          await file.close();
          const { stat: fsStat } = await import("node:fs/promises");
          const stat = await fsStat(target, { bigint: true });
          emit("message", {
            bytes: PNG_BYTES,
            metadata: META,
            stamp: [stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
          });
          emit("exit", 0);
        })();
      });
    };

    enqueueFor(f1);
    const first = await cachedView(
      project,
      { localPath: "scene-a.tif", compositeHash: "shared-hash" },
      { mode: "overview", maxSize: 16 },
      [],
    );
    enqueueFor(f2);
    const second = await cachedView(
      project,
      { localPath: "scene-b.tif", compositeHash: "shared-hash" },
      { mode: "overview", maxSize: 16 },
      [],
    );

    expect(first.url).not.toBe(second.url);
    expect(workerState.instances).toHaveLength(2);
  });
});

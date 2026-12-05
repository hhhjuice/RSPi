import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultConfig } from "../config.js";
import { openDatabase } from "../db/index.js";
import { getProjectPaths } from "../paths.js";
import {
  getAsset,
  getAssetFiles,
  getTransferUsage,
  listProjectAssets,
  upsertAsset,
} from "../registry/index.js";
import { stageAssets } from "./stage.js";
import { downloadArtifact } from "./artifacts.js";
import { describeFiles } from "./files.js";
import { HttpTransferAdapter } from "./http.js";

let cwd: string;
let requests: Array<{ url: string; body: string; range?: string }>;
let base: string;
let server: ReturnType<typeof createServer>;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-stage-"));
  requests = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url!, body: Buffer.concat(chunks).toString(), range: req.headers.range });
    if (req.url!.startsWith("/download/")) {
      if (req.headers.range === "bytes=3-") {
        res.writeHead(206, { "Content-Range": "bytes 3-5/6" });
        res.end("def");
      } else res.end("abcdef");
    } else if (req.url!.startsWith("/main/")) {
      await new Promise((resolve) => setTimeout(resolve, 75));
      res.end(JSON.stringify({ result: { handle: "remote/scene", side: base + "/side/{filename}" } }));
    } else res.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("需要本地测试端口");
  base = "http://127.0.0.1:" + address.port;
});
afterEach(async () => {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok())));
  await rm(cwd, { recursive: true, force: true });
});

function config() {
  const cfg = defaultConfig();
  cfg.transfer.servers.test = {
    adapter: "http",
    upload: {
      url: base + "/main/{filename}",
      receipt: { handle: "$.result.handle", companionUrl: "$.result.side" },
    },
    download: { urlPattern: "^" + base + "/download/", range: true },
    handleTtlHours: 1,
  };
  return cfg;
}

it("独立进程共享 WAL 租约，只上传一次文件集；伴随文件变更、过期或强制暂存会重传", async () => {
  await writeFile(join(cwd, "scene.tif"), "primary");
  await writeFile(join(cwd, "scene.tfw"), "old");
  await writeFile(join(cwd, "scene.tif.ovr"), "unused");
  const cfg = config();
  const script =
    "import {stageAssets} from " +
    JSON.stringify(new URL("../../dist/index.js", import.meta.url).href) +
    "; await stageAssets(process.argv[1],['scene.tif'],'test',{config:JSON.parse(process.argv[2])});";
  const worker = () =>
    new Promise<void>((ok, fail) => {
      const cp = spawn(process.execPath, ["--input-type=module", "-e", script, cwd, JSON.stringify(cfg)], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let message = "";
      cp.stderr.on("data", (chunk) => {
        message += chunk;
      });
      cp.on("error", fail);
      cp.on("exit", (code) => (code ? fail(new Error(message)) : ok()));
    });
  await Promise.all([worker(), worker()]);
  expect(requests.map((r) => r.url)).toEqual(["/main/scene.tif", "/side/scene.tfw"]);
  expect(listProjectAssets(cwd)).toHaveLength(1);
  const asset = getAsset(cwd, "scene.tif")!;
  expect(asset.companions).toEqual(["scene.tfw"]);
  expect(getAssetFiles(cwd, asset.assetId)).toEqual([
    { path: "scene.tif", size: 7, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    { path: "scene.tfw", size: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  ]);
  expect(asset.remoteRefs?.test.handle).toBe("remote/scene");
  await writeFile(join(cwd, "scene.tfw"), "changed sidecar");
  await stageAssets(cwd, [asset.assetId], "test", { config: cfg });
  expect(requests.at(-1)?.body).toBe("changed sidecar");
  expect(getAsset(cwd, asset.assetId)?.compositeHash).not.toBe(asset.compositeHash);
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  db.prepare("UPDATE remote_refs SET expires_at='2001-01-01'").run();
  db.close();
  await stageAssets(cwd, [asset.assetId], "test", { config: cfg });
  await stageAssets(cwd, [asset.assetId], "test", { config: cfg, force: true });
  expect(requests).toHaveLength(8);
});

it("拒绝越界文件和无人确认的大文件；失败租约可以重试", async () => {
  await writeFile(join(cwd, "x.tif"), "test");
  await symlink(process.execPath, join(cwd, "outside.tif"));
  expect(() => upsertAsset(cwd, { localPath: "outside.tif", kind: "raster" })).toThrow(/之外/);
  const cfg = config();
  cfg.permissions.uploadConfirmBytes = 1;
  await expect(stageAssets(cwd, ["x.tif"], "test", { config: cfg })).rejects.toThrow("请父会话预暂存");
  expect(requests).toEqual([]);
  const taskDb = openDatabase(getProjectPaths(cwd).dbPath);
  taskDb.exec("INSERT INTO tasks(task_id,goal,status) VALUES('t1','measure','running')");
  taskDb.close();
  const ready = await stageAssets(cwd, ["x.tif"], "test", {
    config: cfg,
    taskId: "t1",
    stepId: "s1",
    confirmUpload: async () => true,
  });
  await stageAssets(cwd, ["x.tif"], "test", { config: cfg, taskId: "t1", stepId: "s1" });
  expect(getTransferUsage(cwd, "t1")).toEqual({ bytesUp: 4, bytesDown: 0 });
  expect(getTransferUsage(cwd, "t1", "s2")).toEqual({ bytesUp: 0, bytesDown: 0 });
  expect(ready).toEqual([{ assetId: "a1", handle: "remote/scene" }]);
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  db.exec("UPDATE remote_refs SET status='staging',heartbeat_at=1,owner_pid=100");
  db.close();
  await stageAssets(cwd, ["a1"], "test", { config: cfg, confirmUpload: async () => true });
  expect(requests).toHaveLength(2);
  const remoteOnly = upsertAsset(cwd, {
    kind: "other",
    compositeHash: "remote-snapshot",
    remoteRefs: { test: { server: "test", handle: "remote/only", status: "ready" } },
  });
  expect(await stageAssets(cwd, [remoteOnly.assetId], "test", { config: cfg })).toEqual([
    { assetId: remoteOnly.assetId, handle: "remote/only" },
  ]);
  expect(requests).toHaveLength(2);
});

it("重下无校验的暂存文件，按内容去重并将远程句柄写回账本", async () => {
  const cfg = config(),
    adapter = new HttpTransferAdapter(cfg.transfer.servers.test);
  const ref = adapter.matchDownloadable({
    content: [
      {
        type: "resource_link",
        uri: base + "/download/scene.tif",
        name: "scene.tif",
        handle: "remote/product",
      },
    ],
  })[0];
  const local = join(cwd, "partial");
  await writeFile(local, "abc");
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  await adapter.download(ref, local, ctx);
  expect(requests[0].range).toBeUndefined();
  expect(await readFile(local, "utf8")).toBe("abcdef");
  const origin = { tool: "mcp__test__compute", toolCallId: "c1" };
  const db = openDatabase(getProjectPaths(cwd).dbPath);
  db.exec("INSERT INTO tasks(task_id,goal,status) VALUES('t1','measure','running')");
  db.close();
  const first = await downloadArtifact(cwd, "t1", "t1", "test", adapter, ref, ctx, origin);
  const second = await downloadArtifact(
    cwd,
    "t1",
    "t1",
    "test",
    adapter,
    { ...ref, name: "same.tif" },
    ctx,
    origin,
  );
  expect(getTransferUsage(cwd, "t1")).toEqual({ bytesUp: 0, bytesDown: 12 });
  expect(first.producedBy).toEqual(origin);
  expect(first.remoteRefs?.test.handle).toBe("remote/product");
  expect(first.compositeHash).toBe(second.compositeHash);
  expect(await readdir(getProjectPaths(cwd).assetsDir)).toHaveLength(1);
});

it("无扩展名的 ENVI 栅格文件可发现 .hdr 伴随文件并归类为 raster", async () => {
  await writeFile(join(cwd, "001"), "hyperspectral-pixels");
  await writeFile(join(cwd, "001.hdr"), "ENVI\nsamples = 10\nlines = 10\nbands = 4\n");
  const cfg = config();
  const staged = await stageAssets(cwd, ["001"], "test", { config: cfg });
  expect(staged).toHaveLength(1);
  expect(requests.map((r) => r.url)).toEqual(["/main/001", "/side/001.hdr"]);
  const asset = getAsset(cwd, staged[0].assetId)!;
  expect(asset.kind).toBe("raster");
  expect(asset.companions).toEqual(["001.hdr"]);
});

it("重新暂存旧 ENVI 资产时更新分类并保留同一资产和远程句柄", async () => {
  await writeFile(join(cwd, "002"), "hyperspectral-pixels");
  const prior = upsertAsset(cwd, {
    localPath: "002", kind: "other", dataRole: "quantitative", notes: "旧账本",
  });
  await writeFile(join(cwd, "002.HDR"), "ENVI\nsamples = 10\nlines = 10\nbands = 4\n");
  const cfg = config();
  const staged = await stageAssets(cwd, [prior.assetId], "test", { config: cfg });
  expect(staged).toEqual([{ assetId: prior.assetId, handle: "remote/scene" }]);
  expect(getAsset(cwd, prior.assetId)).toMatchObject({
    kind: "raster", dataRole: "quantitative", notes: "旧账本", companions: ["002.HDR"],
  });
  expect(getAsset(cwd, prior.assetId)?.compositeHash).not.toBe(prior.compositeHash);
  expect(await stageAssets(cwd, [prior.assetId], "test", { config: cfg })).toEqual(staged);
  expect(requests.map((request) => request.url)).toEqual(["/main/002", "/side/002.HDR"]);
});

it("disambiguates same-name artifacts with different hashes, enforces subagent step outputs, detects fencing loss, and discovers .shp companions", async () => {
  vi.unstubAllEnvs();
  const cfg = config();
  const adapter = new HttpTransferAdapter(cfg.transfer.servers.test);
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  const origin = { tool: "mcp__test__compute", toolCallId: "c2" };

  let downloadBody = "artifact-payload-A";
  const dynamicServer = createServer((_req, res) => {
    res.end(downloadBody);
  });
  dynamicServer.listen(0, "127.0.0.1");
  await once(dynamicServer, "listening");
  const dynAddr = dynamicServer.address();
  if (!dynAddr || typeof dynAddr === "string") throw new Error("port");
  const dynBase = `http://127.0.0.1:${dynAddr.port}`;

  try {
    const db = openDatabase(getProjectPaths(cwd).dbPath);
    db.exec("INSERT INTO tasks(task_id,goal,status) VALUES('t2','artifact test','running')");
    db.close();

    const a1 = await downloadArtifact(
      cwd, "t2", "t2", "test", adapter,
      { url: dynBase + "/1", name: "out.tif", handle: "h1" },
      ctx, origin,
    );
    expect(a1.localPath).toBe("outputs/t2/artifacts/out.tif");

    downloadBody = "artifact-payload-B-different";
    const hashB = createHash("sha256").update(downloadBody).digest("hex");
    const a2 = await downloadArtifact(
      cwd, "t2", "t2", "test", adapter,
      { url: dynBase + "/2", name: "out.tif", handle: "h2" },
      ctx, origin,
    );
    expect(a2.localPath).toBe(`outputs/t2/artifacts/${hashB}-out.tif`);
    expect(await readFile(join(cwd, "outputs/t2/artifacts/out.tif"), "utf8")).toBe("artifact-payload-A");
    expect(await readFile(join(cwd, a2.localPath!), "utf8")).toBe("artifact-payload-B-different");

    await writeFile(join(cwd, `outputs/t2/artifacts/${hashB}-out.tif`), "tampered");
    await expect(
      downloadArtifact(cwd, "t2", "t2", "test", adapter, { url: dynBase + "/3", name: "out.tif", handle: "h3" }, ctx, origin),
    ).rejects.toThrow("现有产物内容与哈希不符");

    vi.stubEnv("RSPI_SUBAGENT", "1");
    vi.stubEnv("RSPI_STEP_DIR", "outputs/t2/steps/s1");
    const subArt = await downloadArtifact(
      cwd, "t2", "t2", "test", adapter,
      { url: dynBase + "/4", name: "sub.tif", handle: "h4" },
      ctx, { ...origin, stepId: "s1" },
    );
    expect(subArt.localPath).toBe("outputs/t2/steps/s1/artifacts/sub.tif");
    vi.unstubAllEnvs();

    for (const ext of [".shp", ".shx", ".dbf", ".prj", ".cpg", ".qix"]) {
      await writeFile(join(cwd, "parcel" + ext), ext);
    }
    const shpDb = openDatabase(getProjectPaths(cwd).dbPath);
    try {
      const { set } = describeFiles(shpDb, cwd, "parcel.shp", []);
      expect(set.companions.map((p) => basename(p))).toEqual([
        "parcel.cpg", "parcel.dbf", "parcel.prj", "parcel.qix", "parcel.shx",
      ]);
    } finally {
      shpDb.close();
    }

    await writeFile(join(cwd, "fenced.tif"), "data");
    const fencedServer = createServer(async (req, res) => {
      if (req.url?.startsWith("/main/")) {
        const ldb = openDatabase(getProjectPaths(cwd).dbPath);
        ldb.exec("UPDATE remote_refs SET owner_pid=999999 WHERE server='test'");
        ldb.close();
      }
      res.end(JSON.stringify({ result: { handle: "remote/fenced" } }));
    });
    fencedServer.listen(0, "127.0.0.1");
    await once(fencedServer, "listening");
    const fAddr = fencedServer.address();
    if (!fAddr || typeof fAddr === "string") throw new Error("port");
    try {
      const fCfg = defaultConfig();
      fCfg.transfer.servers.test = {
        adapter: "http",
        upload: { url: `http://127.0.0.1:${fAddr.port}/main/{filename}`, receipt: { handle: "$.result.handle" } },
      };
      await expect(stageAssets(cwd, ["fenced.tif"], "test", { config: fCfg })).rejects.toThrow();
    } finally {
      fencedServer.closeAllConnections();
      await new Promise<void>((ok) => fencedServer.close(() => ok()));
    }
  } finally {
    vi.unstubAllEnvs();
    dynamicServer.closeAllConnections();
    await new Promise<void>((ok) => dynamicServer.close(() => ok()));
  }
});

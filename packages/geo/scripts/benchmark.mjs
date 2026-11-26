import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fromCustomClient, fromFile } from "geotiff";

// Repeat actual sensor pixels in a valid single-strip GeoTIFF without allocating the scene in RAM.
async function makeLoadFixture(input, output) {
  const original = await fromFile(input);
  try {
    const image = await original.getImage();
    const bands = image.getSamplesPerPixel();
    assert.ok(
      bands >= 2 && bands <= 32 && image.getBitsPerSample(0) === 16 && image.getSampleFormat(0) === 1,
      "请输入 uint16 多波段 GeoTIFF",
    );
    const w = Math.min(image.getWidth(), 256),
      h = Math.min(image.getHeight(), 256);
    const source = await image.readRasters({ window: [0, 0, w, h], interleave: true });
    const width = 4096,
      height = Math.ceil((240 * 1024 ** 2) / (width * bands * 2));
    const bytes = width * height * bands * 2;
    const header = Buffer.alloc(1024);
    const epsg = image.getGeoKeys()?.ProjectedCSTypeGeoKey;
    assert.ok(Number.isInteger(epsg), "样本须声明投影 CRS");
    const [x, y] = image.getOrigin(),
      [dx, dy] = image.getResolution();
    const tags = [
      [256, 4, 1, width],
      [257, 4, 1, height],
      [258, 3, bands, 320],
      [259, 3, 1, 1],
      [262, 3, 1, 1],
      [273, 4, 1, 1024],
      [277, 3, 1, bands],
      [278, 4, 1, height],
      [279, 4, 1, bytes],
      [284, 3, 1, 1],
      [33550, 12, 3, 500],
      [33922, 12, 6, 540],
      [34735, 3, 16, 620],
    ];
    header.write("II");
    header.writeUInt16LE(42, 2);
    header.writeUInt32LE(8, 4);
    header.writeUInt16LE(tags.length, 8);
    for (const [i, [id, type, count, value]] of tags.entries()) {
      const pos = 10 + i * 12;
      header.writeUInt16LE(id, pos);
      header.writeUInt16LE(type, pos + 2);
      header.writeUInt32LE(count, pos + 4);
      if (id === 258 && bands === 2) {
        header.writeUInt16LE(16, pos + 8);
        header.writeUInt16LE(16, pos + 10);
      } else if (type === 3 && count === 1) header.writeUInt16LE(value, pos + 8);
      else header.writeUInt32LE(value, pos + 8);
    }
    for (let i = 0; i < bands; i++) header.writeUInt16LE(16, 320 + i * 2);
    [dx, -dy, 0].forEach((v, i) => header.writeDoubleLE(v, 500 + i * 8));
    [0, 0, 0, x, y, 0].forEach((v, i) => header.writeDoubleLE(v, 540 + i * 8));
    [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, epsg].forEach((v, i) =>
      header.writeUInt16LE(v, 620 + i * 2),
    );
    const file = await open(output, "wx");
    try {
      await file.writeFile(header);
      const row = Buffer.alloc(width * bands * 2);
      for (let y = 0; y < height; y++) {
        for (let i = 0; i < w * bands; i++) row.writeUInt16LE(source[(y % h) * w * bands + i], i * 2);
        for (let cols = w; cols < width; cols += w)
          row.copy(row, cols * bands * 2, 0, Math.min(w, width - cols) * bands * 2);
        await file.writeFile(row);
      }
    } finally {
      await file.close();
    }
  } finally {
    await original.close();
  }
}

async function measure(root, mode) {
  const { createApp } = await import("../../server/dist/app.js");
  const { upsertAsset } = await import("@rspi/core");
  const name = mode === "range" ? "sensor.tif" : "load.tif";
  const asset = upsertAsset(root, { kind: "raster", localPath: name });
  const { app, pool } = createApp({ cwd: root, agentDir: join(root, "agent") });
  const post = await app.request("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rootPath: root }),
  });
  assert.equal(post.status, 201);
  const { id } = await post.json();
  const mib = (bytes) => +(bytes / 1024 ** 2).toFixed(1);
  const baseline = mib(process.memoryUsage().rss);
  const output = {
    mode,
    fileMiB: mib((await stat(join(root, name))).size),
    node: process.version,
    baselineRssMiB: baseline,
  };
  try {
    if (mode === "range") {
      let requests = 0,
        transferred = 0;
      const client = {
        url: "/api/files/" + id + "/" + name,
        async request(init) {
          assert.ok(new Headers(init.headers).has("Range"));
          const response = await app.request(this.url, { headers: init.headers });
          assert.equal(response.status, 206);
          requests++;
          transferred += Number(response.headers.get("Content-Length"));
          return {
            ok: true,
            status: 206,
            getHeader: (k) => response.headers.get(k),
            getData: () => response.arrayBuffer(),
          };
        },
      };
      const start = performance.now();
      const tiff = await fromCustomClient(client, { allowFullFile: false, blockSize: 65536, maxRanges: 1 });
      const image = await tiff.getImage();
      // The native reader decodes the three display bands from HTTP Range slices.
      await image.readRasters({
        samples: [0, 1, 2],
        width: Math.min(256, image.getWidth()),
        height: Math.min(256, image.getHeight()),
      });
      Object.assign(output, {
        dimensions: [image.getWidth(), image.getHeight(), image.getSamplesPerPixel()],
        elapsedMs: Math.round(performance.now() - start),
        requests206: requests,
        transferredMiB: mib(transferred),
      });
    } else {
      for (const [key, query] of [
        ["overview", "size=768"],
        ["window", "size=512&bboxCrs=pixel&bbox=1024,1024,1536,1536"],
      ]) {
        const start = performance.now();
        const response = await app.request(
          "/api/projects/" + id + "/views/" + key + "?asset=" + asset.assetId + "&" + query,
        );
        assert.equal(response.status, 200, await response.clone().text());
        const metadata = await response.json();
        const png = await app.request(metadata.url);
        assert.equal(png.status, 200);
        const data = Buffer.from(await png.arrayBuffer());
        assert.equal(data.subarray(1, 4).toString(), "PNG");
        output[key] = {
          dimensions: [metadata.width, metadata.height],
          elapsedMs: Math.round(performance.now() - start),
          pngBytes: data.length,
        };
      }
    }
    output.peakRssMiB = +(process.resourceUsage().maxRSS / 1024).toFixed(1);
    console.log(JSON.stringify(output));
  } finally {
    await pool.shutdown();
  }
}

if (process.argv[2] === "--measure") await measure(process.argv[3], process.argv[4]);
else {
  if (!process.argv[2])
    throw Error(
      "用法：pnpm --filter @rspi/geo bench:raster /absolute/path/to/uint16-multiband.tif（先 pnpm build）",
    );
  const source = await realpath(resolve(process.argv[2]));
  const root = await mkdtemp(join(tmpdir(), "rspi-raster-benchmark-"));
  try {
    await copyFile(source, join(root, "sensor.tif"));
    await makeLoadFixture(source, join(root, "load.tif"));
    for (const mode of ["range", "preview"]) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--measure", root, mode], {
        stdio: "inherit",
      });
      assert.equal(child.status, 0, "benchmark child failed");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

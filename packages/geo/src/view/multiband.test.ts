import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { writeArrayBuffer } from "geotiff";
import { expect, it } from "vitest";
import { inspectRaster, samplesFor } from "../raster.js";
import { renderRasterView } from "./index.js";

function pngInfo(buf: Buffer) {
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), idat: Buffer[] = [];
  for (let o = 8; o < buf.length; ) { const len = buf.readUInt32BE(o), t = buf.toString("ascii", o + 4, o + 8); if (t === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len)); o += 12 + len; }
  const raw = inflateSync(Buffer.concat(idat)), data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) data.set(raw.subarray(y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)), y * w * 4);
  return { width: w, height: h, data };
}

it("reads an oversized interleaved uint16 strip through overview, statistics and repeated zooms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rspi-uint16-"));
  try {
    const path = join(dir, "uint16.tif"), size = 2048, values = new Uint16Array(size * size * 4);
    for (let i = 0; i < values.length; i += 4) { const x = (i >> 2) % size, y = Math.floor((i >> 2) / size); values[i] = x; values[i + 1] = y; values[i + 2] = x + y; values[i + 3] = 100 + x; }
    await writeFile(path, new Uint8Array(writeArrayBuffer(values, { width: size, height: size, ProjectedCSTypeGeoKey: 32632, GTModelTypeGeoKey: 1, ModelTiepoint: [0, 0, 0, 500000, 100000, 0], ModelPixelScale: [10, 10, 0] })));
    expect(await inspectRaster(path)).toMatchObject({ spatial: { width: size, height: size, blockBytes: 32 * 1024 ** 2 }, spectral: { bandCount: 4, dtype: "uint16", hasAlpha: false } });
    expect(pngInfo((await renderRasterView(path, { mode: "overview", maxSize: 128, bands: [4, 3, 2] })).png).width).toBe(128);
    for (const x of [100, 500, 1500]) {
      const r = await samplesFor(path, { mode: "window", bbox: [x, 500, x + 16, 516], bboxCrs: "pixel" }, [4, 2], 256);
      expect([r.data[0][0], r.data[1][0], r.data[0][255]]).toEqual([x + 100, 500, x + 115]);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 15_000);

it.skipIf(!process.env.RSPI_TEST_UINT16_TIFF)("renders real sensor data through both overview and exact-window reads", async () => {
  const path = process.env.RSPI_TEST_UINT16_TIFF!, { spatial, spectral } = await inspectRaster(path);
  expect(spectral.dtype).toBe("uint16"); expect(spectral.bandCount).toBeGreaterThan(1);
  const cx = Math.floor(spatial.width! / 2), cy = Math.floor(spatial.height! / 2);
  for (const options of [{ mode: "overview", maxSize: 512 }, { mode: "window", bbox: [cx, cy, cx + 32, cy + 32], bboxCrs: "pixel", maxSize: 32 }] as const) {
    const r = await renderRasterView(path, { ...options, bands: [2, 1, 2] }), img = pngInfo(r.png);
    expect(img.data.length).toBe(r.metadata.width * r.metadata.height * 4); expect(img.data.some((v) => v > 0)).toBe(true);
  }
});

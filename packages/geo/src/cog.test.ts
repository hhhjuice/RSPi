import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectRaster } from "./raster.js";

async function createPyramid(path: string, smallestFirst: boolean) {
  const tile = 256, bytes = tile * tile * 2, dataStart = 65536;
  const levels = Array.from({ length: 7 }, (_, i) => ({ w: 16384 >> i, h: 8192 >> i, n: Math.ceil((16384 >> i) / tile) * Math.ceil((8192 >> i) / tile), start: 0 }));
  let nextByte = dataStart;
  for (const l of smallestFirst ? [...levels].reverse() : levels) { l.start = nextByte; nextByte += l.n * bytes; }
  const hdr = Buffer.alloc(dataStart);
  hdr.write("II"); hdr.writeUInt16LE(42, 2); hdr.writeUInt32LE(8, 4);
  for (let i = 0, table = 2048; i < levels.length; i++) {
    const l = levels[i], off = table, cnt = off + l.n * 4; table = cnt + l.n * 4;
    for (let t = 0; t < l.n; t++) { hdr.writeUInt32LE(l.start + t * bytes, off + t * 4); hdr.writeUInt32LE(bytes, cnt + t * 4); }
    const scOff = 40000 + 24 * i;
    [30 * 2 ** i, 30 * 2 ** i, 0].forEach((v, k) => hdr.writeDoubleLE(v, scOff + 8 * k));
    [0, 0, 0, 500000, 4200000, 0].forEach((v, k) => hdr.writeDoubleLE(v, 41000 + 8 * k));
    [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32615].forEach((v, k) => hdr.writeUInt16LE(v, 42000 + 2 * k));
    const tags = [[254, 4, 1, i ? 1 : 0], [256, 4, 1, l.w], [257, 4, 1, l.h], [258, 3, 1, 16], [259, 3, 1, 1], [262, 3, 1, 1], [277, 3, 1, 1], [284, 3, 1, 1], [322, 4, 1, tile], [323, 4, 1, tile], [324, 4, l.n, l.n === 1 ? l.start : off], [325, 4, l.n, l.n === 1 ? bytes : cnt], [33550, 12, 3, scOff], [33922, 12, 6, 41000], [34735, 3, 16, 42000]];
    const dir = 8 + i * 256; hdr.writeUInt16LE(tags.length, dir);
    tags.forEach(([tag, type, count, val], j) => { const p = dir + 2 + j * 12; hdr.writeUInt16LE(tag, p); hdr.writeUInt16LE(type, p + 2); hdr.writeUInt32LE(count, p + 4); if (type === 3 && count === 1) hdr.writeUInt16LE(val, p + 8); else hdr.writeUInt32LE(val, p + 8); });
    hdr.writeUInt32LE(i === levels.length - 1 ? 0 : dir + 256, dir + 2 + tags.length * 12);
  }
  const f = await open(path, "wx");
  try { await f.writeFile(hdr); await f.truncate(nextByte); } finally { await f.close(); }
}

it("distinguishes cloud-ordered tiled TIFFs without a GDAL marker from full-resolution-first layouts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rspi-cog-"));
  try {
    for (const valid of [true, false]) {
      const p = join(dir, valid ? "cloud.tif" : "ordinary.tif");
      await createPyramid(p, valid);
      const { spatial, spectral } = await inspectRaster(p);
      expect(spatial.fileSize).toBeGreaterThan(300 * 1024 ** 2);
      expect(spatial).toMatchObject({ crs: "EPSG:32615", isCog: valid });
      expect(spatial.overviewLevels).toHaveLength(6);
      expect(spectral.dtype).toBe("uint16");
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

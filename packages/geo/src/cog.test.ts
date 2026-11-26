import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { inspectRaster } from "./raster.js";

// TIFF IFDs and offset tables fit in a short header. Sparse zero-filled pixel payloads
// retain valid tile offsets/counts for all levels in this > 300 MiB uint16 TIFF.
async function createPyramid(path: string, smallestFirst: boolean) {
  const tile = 256,
    bytes = tile * tile * 2;
  const levels = Array.from({ length: 7 }, (_, i) => ({
    width: 16384 >> i,
    height: 8192 >> i,
    n: Math.ceil((16384 >> i) / tile) * Math.ceil((8192 >> i) / tile),
    start: 0,
  }));
  const dataStart = 65536;
  let nextByte = dataStart;
  for (const level of smallestFirst ? [...levels].reverse() : levels) {
    level.start = nextByte;
    nextByte += level.n * bytes;
  }
  const header = Buffer.alloc(dataStart);
  header.write("II");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  let table = 2048;
  for (const [i, level] of levels.entries()) {
    const offsets = table,
      counts = offsets + level.n * 4;
    table = counts + level.n * 4;
    for (let t = 0; t < level.n; t++) {
      header.writeUInt32LE(level.start + t * bytes, offsets + t * 4);
      header.writeUInt32LE(bytes, counts + t * 4);
    }
    const scaleOffset = 40000 + 24 * i;
    [30 * 2 ** i, 30 * 2 ** i, 0].forEach((v, k) => header.writeDoubleLE(v, scaleOffset + 8 * k));
    [0, 0, 0, 500000, 4200000, 0].forEach((v, k) => header.writeDoubleLE(v, 41000 + 8 * k));
    [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 32615].forEach((v, k) =>
      header.writeUInt16LE(v, 42000 + 2 * k),
    );
    const tags = [
      [254, 4, 1, i ? 1 : 0],
      [256, 4, 1, level.width],
      [257, 4, 1, level.height],
      [258, 3, 1, 16],
      [259, 3, 1, 1],
      [262, 3, 1, 1],
      [277, 3, 1, 1],
      [284, 3, 1, 1],
      [322, 4, 1, tile],
      [323, 4, 1, tile],
      [324, 4, level.n, level.n === 1 ? level.start : offsets],
      [325, 4, level.n, level.n === 1 ? bytes : counts],
      [33550, 12, 3, scaleOffset],
      [33922, 12, 6, 41000],
      [34735, 3, 16, 42000],
    ];
    const dir = 8 + i * 256;
    header.writeUInt16LE(tags.length, dir);
    for (const [j, [tag, type, count, value]] of tags.entries()) {
      const pos = dir + 2 + j * 12;
      header.writeUInt16LE(tag, pos);
      header.writeUInt16LE(type, pos + 2);
      header.writeUInt32LE(count, pos + 4);
      if (type === 3 && count === 1) header.writeUInt16LE(value, pos + 8);
      else header.writeUInt32LE(value, pos + 8);
    }
    header.writeUInt32LE(i === levels.length - 1 ? 0 : dir + 256, dir + 2 + tags.length * 12);
  }
  const file = await open(path, "wx");
  try {
    await file.writeFile(header);
    await file.truncate(nextByte);
  } finally {
    await file.close();
  }
}

it("distinguishes cloud-ordered tiled TIFFs without a GDAL marker from full-resolution-first layouts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rspi-cog-"));
  try {
    for (const valid of [true, false]) {
      const path = join(dir, valid ? "cloud.tif" : "ordinary.tif");
      await createPyramid(path, valid);
      const { spatial, spectral } = await inspectRaster(path);
      expect(spatial.fileSize).toBeGreaterThan(300 * 1024 ** 2);
      expect(spatial.crs).toBe("EPSG:32615");
      expect(spatial.isCog).toBe(valid);
      expect(spatial.overviewLevels).toHaveLength(6);
      expect(spectral.dtype).toBe("uint16");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

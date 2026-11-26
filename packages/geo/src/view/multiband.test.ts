import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeArrayBuffer } from "geotiff";
import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { inspectRaster, samplesFor } from "../raster.js";
import { renderRasterView } from "./index.js";

// A 32 MiB, uint16, four-band TIFF with nonconstant data, in one native strip.
// RSPI_TEST_UINT16_TIFF additionally exercises a user-supplied real sensor scene.
it("reads an oversized interleaved uint16 strip through overview, statistics and repeated zooms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rspi-uint16-"));
  try {
    const path = join(dir, "uint16.tif");
    const size = 2048;
    const values = new Uint16Array(size * size * 4);
    for (let i = 0; i < values.length; i += 4) {
      const x = (i / 4) % size,
        y = Math.floor(i / 4 / size);
      values[i] = x;
      values[i + 1] = y;
      values[i + 2] = x + y;
      values[i + 3] = 100 + x;
    }
    await writeFile(
      path,
      new Uint8Array(
        writeArrayBuffer(values, {
          width: size,
          height: size,
          ProjectedCSTypeGeoKey: 32632,
          GTModelTypeGeoKey: 1,
          ModelTiepoint: [0, 0, 0, 500000, 100000, 0],
          ModelPixelScale: [10, 10, 0],
        }),
      ),
    );
    const info = await inspectRaster(path);
    expect(info).toMatchObject({
      spatial: { width: size, height: size, blockBytes: 32 * 1024 ** 2 },
      spectral: { bandCount: 4, dtype: "uint16", hasAlpha: false },
    });
    const overview = await renderRasterView(path, { mode: "overview", maxSize: 128, bands: [4, 3, 2] });
    expect(PNG.sync.read(overview.png).width).toBe(128);
    for (const x of [100, 500, 1500]) {
      const r = await samplesFor(
        path,
        { mode: "window", bbox: [x, 500, x + 16, 516], bboxCrs: "pixel" },
        [4, 2],
        256,
      );
      expect(r.data[0][0]).toBe(x + 100);
      expect(r.data[1][0]).toBe(500);
      expect(r.data[0][255]).toBe(x + 115);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it.skipIf(!process.env.RSPI_TEST_UINT16_TIFF)(
  "renders real sensor data through both overview and exact-window reads",
  async () => {
    const path = process.env.RSPI_TEST_UINT16_TIFF!;
    const { spatial, spectral } = await inspectRaster(path);
    expect(spectral.dtype).toBe("uint16");
    expect(spectral.bandCount).toBeGreaterThan(1);
    const cx = Math.floor(spatial.width! / 2),
      cy = Math.floor(spatial.height! / 2);
    for (const options of [
      { mode: "overview", maxSize: 512 },
      { mode: "window", bbox: [cx, cy, cx + 32, cy + 32], bboxCrs: "pixel", maxSize: 32 },
    ] as const) {
      const r = await renderRasterView(path, { ...options, bands: [2, 1, 2] });
      const png = PNG.sync.read(r.png);
      expect(png.data.length).toBe(r.metadata.width * r.metadata.height * 4);
      expect(png.data.some((v) => v > 0)).toBe(true);
    }
  },
);

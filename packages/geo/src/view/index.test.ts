import { mkdtemp, open, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeArrayBuffer, type GeotiffWriterMetadata } from "geotiff";
import { PNG } from "pngjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderRasterView, type ViewMetadata } from "./index.js";
import { drawGrid, drawMask, drawVector } from "./overlay.js";
import { inspectRaster } from "../raster.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "rspi-raster-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function tiff(extra: GeotiffWriterMetadata = {}) {
  const path = join(dir, "data.tif");
  const bytes = writeArrayBuffer(new Uint8Array([0, 10, 20, 30, 40, 50, 60, 70]), {
    width: 4, height: 2, ModelTiepoint: [0, 0, 0, 110, 45, 0], ModelPixelScale: [0.5, 0.5, 0],
    GeographicTypeGeoKey: 4326, GDAL_NODATA: "0", ...extra,
  });
  await writeFile(path, new Uint8Array(bytes));
  return path;
}

it("renders original pixels and transparent nodata with the geographic extent", async () => {
  const { png, metadata } = await renderRasterView(await tiff(), { mode: "overview" });
  expect(metadata).toMatchObject({ bbox: [110, 44, 112, 45], crs: "EPSG:4326", pixelWindow: [0, 0, 4, 2] });
  const image = PNG.sync.read(Buffer.from(png));
  expect([image.width, image.height]).toEqual([4, 2]);
  expect(image.data[3]).toBe(0);
  expect(image.data[7]).toBe(255);
  expect(image.data[4]).toBeLessThan(image.data[28]);
});

it("clips a native bbox to pixel edges and downsamples the requested region", async () => {
  const { metadata } = await renderRasterView(await tiff(), { mode: "window", bbox: [110.6, 43, 113, 44.8], maxSize: 2 });
  expect(metadata).toMatchObject({ width: 2, height: 1, bbox: [110.5, 44, 112, 45], pixelWindow: [1, 0, 3, 2] });
});

it("handles pixel-is-point and tiepoints away from pixel zero", async () => {
  const path = await tiff({ ModelTiepoint: [1, 1, 0, 110, 45, 0], GTRasterTypeGeoKey: 2 });
  const { metadata } = await renderRasterView(path, { mode: "overview" });
  expect(metadata.bbox).toEqual([109.25, 44.75, 111.25, 45.75]);
});

it("returns pixel coordinates for unknown projections and rejects geographic crop", async () => {
  const path = await tiff({ ProjectedCSTypeGeoKey: 32767 });
  const view = await renderRasterView(path, { mode: "window", bbox: [1, 0, 3, 1], bboxCrs: "pixel" });
  expect(view.metadata).toMatchObject({ crs: null, bbox: [1, 0, 3, 1], frame: "pixel", pixelWindow: [1, 0, 2, 1] });
  await expect(renderRasterView(path, { mode: "window", bbox: [110, 44, 112, 45], bboxCrs: "EPSG:4326" })).rejects.toThrow();
});

it("rejects empty windows, invalid dimensions and out-of-range bands", async () => {
  const path = await tiff();
  for (const options of [
    { mode: "window", bbox: [1, 2, 3, 4] }, { mode: "overview", maxSize: 20000 }, { mode: "overview", bands: [3] },
  ] as const) await expect(renderRasterView(path, options)).rejects.toThrow();
});

it("converts WGS84 crop bounds to a projected image's native extent", async () => {
  const path = await tiff({
    ProjectedCSTypeGeoKey: 3857, GTModelTypeGeoKey: 1,
    ModelTiepoint: [0, 0, 0, 0, 100000, 0], ModelPixelScale: [50000, 50000, 0]
  });
  const { metadata } = await renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:4326", bbox: [0, 0.45, 0.89, 0.89],
  });
  expect(metadata).toMatchObject({
    crs: "EPSG:3857", frame: "projected", pixelWindow: [0, 0, 2, 1],
    bbox: [0, 50000, 100000, 100000]
  });
});

it("converts WGS84 crop bounds into the CGCS2000 raster CRS", async () => {
  const path = await tiff({ GeographicTypeGeoKey: 4490, GTModelTypeGeoKey: 2 });
  const { metadata } = await renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:4326", bbox: [110.6, 44.1, 111.4, 44.4],
  });
  expect(metadata).toMatchObject({
    crs: "EPSG:4490", frame: "geographic", pixelWindow: [1, 1, 2, 1], bbox: [110.5, 44, 111.5, 44.5],
  });
});

it("converts WGS84 crop bounds into CGCS2000 Gauss-Kruger coordinates", async () => {
  const path = await tiff({
    ProjectedCSTypeGeoKey: 4547, GTModelTypeGeoKey: 1,
    ModelTiepoint: [0, 0, 0, 499800, 100, 0], ModelPixelScale: [100, 100, 0],
  });
  const { metadata } = await renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:4326", bbox: [113.9995, -0.0003, 114.0005, 0.0003],
  });
  expect(metadata).toMatchObject({
    crs: "EPSG:4547", pixelWindow: [1, 0, 2, 2], bbox: [499900, -100, 500100, 100],
  });
});

it("converts crop bounds from a registered polar CRS into a geographic raster", async () => {
  const path = await tiff({ ModelTiepoint: [0, 0, 0, -50, 90, 0], ModelPixelScale: [2.5, 0.5, 0] });
  const { metadata } = await renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:3413", bbox: [-1000, -60000, 1000, -55000],
  });
  expect(metadata).toMatchObject({
    crs: "EPSG:4326", pixelWindow: [1, 1, 2, 1], bbox: [-47.5, 89, -42.5, 89.5],
  });
});

it("names the unknown bbox CRS and suggests a supported coordinate space", async () => {
  await expect(renderRasterView(await tiff(), {
    mode: "window", bboxCrs: "EPSG:999999", bbox: [110.6, 44.1, 111.4, 44.4],
  })).rejects.toThrow(/EPSG:999999.*像素坐标/);
});

it("names both coordinate systems when an offline datum grid is unavailable", async () => {
  const path = await tiff({ ModelTiepoint: [0, 0, 0, -3, 54, 0] });
  await expect(renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:27700", bbox: [428000, 442000, 429000, 443000],
  })).rejects.toThrow(/EPSG:27700.*EPSG:4326.*像素坐标/);
});

it("rejects non-degree geographic units before interpreting a bbox", async () => {
  const path = await tiff({ ModelTiepoint: [0, 0, 0, 0, 50, 0] });
  await expect(renderRasterView(path, {
    mode: "window", bboxCrs: "EPSG:4807", bbox: [0.1, 48.8, 0.2, 48.9],
  })).rejects.toThrow(/EPSG:4807.*角度单位/);
});

it("respects explicit one-based band order in a three-channel preview", async () => {
  const path = join(dir, "rgb.tif");
  await writeFile(path, new Uint8Array(writeArrayBuffer(new Uint8Array([255, 0, 42, 0, 255, 42]), { width: 2, height: 1 })));
  const { png } = await renderRasterView(path, { mode: "overview", bands: [3, 2, 1] });
  expect(Array.from(PNG.sync.read(png).data)).toEqual([42, 0, 255, 255, 42, 255, 0, 255]);
});

it("does not place geocentric coordinates in a geographic layer", async () => {
  const path = await tiff({ GTModelTypeGeoKey: 3 });
  const view = await renderRasterView(path, { mode: "overview" });
  expect(view.metadata).toMatchObject({ crs: null, frame: "pixel", bbox: [0, 0, 4, 2] });
});

it("renders a sparse large strip-organized TIFF by reading only the sampled strips", async () => {
  // The 144 MB raster contains blank 12 kB rows. The sparse file avoids a full test allocation.
  const path = join(dir, "large.tif");
  const size = 12000;
  const offsetTable = 128, countTable = offsetTable + 4 * size, pixels = countTable + 4 * size;
  const header = Buffer.alloc(pixels);
  header.write("II"); header.writeUInt16LE(42, 2); header.writeUInt32LE(8, 4);
  const tags = [[256, 4, 1, size], [257, 4, 1, size], [258, 3, 1, 8], [259, 3, 1, 1],
  [262, 3, 1, 1], [273, 4, size, offsetTable], [277, 3, 1, 1], [278, 4, 1, 1], [279, 4, size, countTable]];
  header.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, type, count, value], i) => {
    const offset = 10 + i * 12;
    header.writeUInt16LE(tag, offset); header.writeUInt16LE(type, offset + 2);
    header.writeUInt32LE(count, offset + 4); header.writeUInt32LE(value, offset + 8);
  });
  for (let i = 0; i < size; i++) {
    header.writeUInt32LE(pixels + i * size, offsetTable + 4 * i);
    header.writeUInt32LE(size, countTable + 4 * i);
  }
  await writeFile(path, header);
  await truncate(path, pixels + size * size);
  const { metadata, png } = await renderRasterView(path, { mode: "overview", maxSize: 8 });
  expect(metadata).toMatchObject({ width: 8, height: 8, pixelWindow: [0, 0, size, size] });
  expect(PNG.sync.read(png).data.length).toBe(256);

  // Mark the same raster as a single strip. The declared decoded block is now 144 MB.
  const stripTag = 10 + 7 * 12;
  header.writeUInt32LE(size, stripTag + 8);
  for (const [i, value] of [[5, pixels], [8, size * size]]) {
    header.writeUInt32LE(1, 10 + i * 12 + 4);
    header.writeUInt32LE(value, 10 + i * 12 + 8);
  }
  await writeFile(path, header);
  await truncate(path, pixels + size * size);
  const handle = await open(path, "r+");
  try {
    // Far from the start of the 144 MB strip. Only two adjacent bytes matter for this crop.
    await handle.write(Buffer.from([200, 20]), 0, 2, pixels + 10000 * size + 1000);
    const crop = await renderRasterView(handle, { mode: "window", bbox: [1000, 10000, 1002, 10001] });
    expect(Array.from(PNG.sync.read(crop.png).data)).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
    const overview = await renderRasterView(handle, { mode: "overview", maxSize: 8 });
    expect([overview.metadata.width, overview.metadata.height]).toEqual([8, 8]);

    // Compressed contents cannot be decoded at arbitrary offsets. Reject the oversized
    // block before the decoder tries to access the payload.
    const compression = Buffer.alloc(4);
    compression.writeUInt16LE(5);
    await handle.write(compression, 0, 4, 10 + 3 * 12 + 8);
    await expect(renderRasterView(handle, { mode: "overview", maxSize: 8 })).rejects.toThrow(/条带过大/);
  } finally { await handle.close(); }
});


it("preserves dark RGB colors, zero-valued channels and all-channel nodata", async () => {
  const path = join(dir, "dark.tif");
  const values = new Uint8Array([0, 0, 0, 0, 35, 12, 255, 0, 0]);
  await writeFile(path, new Uint8Array(writeArrayBuffer(values, { width: 3, height: 1, GDAL_NODATA: "0" })));
  const { png } = await renderRasterView(path, { mode: "overview" });
  expect(Array.from(PNG.sync.read(png).data)).toEqual([0, 0, 0, 0, 0, 35, 12, 255, 255, 0, 0, 255]);
});

it.each([
  { extra: 2, sample: [0, 25, 40, 64], expected: [0, 25, 40, 64] },
  { extra: 1, sample: [0, 25, 40, 64], expected: [0, 100, 159, 64] },
])("retains TIFF ExtraSamples=$extra through inspection and preview", async ({ extra, sample, expected }) => {
  const path = join(dir, "rgba.tif");
  const values = new Uint8Array([...sample, 255, 35, 20, 255]);
  await writeFile(path, new Uint8Array(writeArrayBuffer(values, {
    width: 2, height: 1, PhotometricInterpretation: 2, ExtraSamples: [extra],
  })));
  expect((await inspectRaster(path)).spectral.hasAlpha).toBe(true);
  const { png } = await renderRasterView(path, { mode: "overview" });
  expect(Array.from(PNG.sync.read(png).data)).toEqual([...expected, 255, 35, 20, 255]);
});

it.each([
  { samples: 2, photometric: 1, values: [120, 32768, 240, 65535] },
  { samples: 4, photometric: 2, values: [30, 50, 70, 32768, 80, 90, 100, 65535] },
])("keeps 16-bit alpha coverage for $samples samples", async ({ values, photometric }) => {
  const path = join(dir, "coverage.tif");
  await writeFile(path, new Uint8Array(writeArrayBuffer(new Uint16Array(values), {
    width: 2, height: 1, PhotometricInterpretation: photometric, ExtraSamples: [2],
  })));
  const { png } = await renderRasterView(path, { mode: "overview" });
  const pixels = PNG.sync.read(png).data;
  expect([pixels[3], pixels[7]]).toEqual([128, 255]);
});

it.each([
  { format: 2, bits: 16, planar: 1, littleEndian: true },
  { format: 3, bits: 32, planar: 2, littleEndian: false },
])("reads typed oversized strips in planar configuration $planar using file endianness", async ({ format, bits, planar, littleEndian }) => {
  const path = join(dir, "large-multiband.tif");
  const width = 4096, height = 2050, bytes = bits / 8;
  const pixels = 256;
  const planeSize = width * height * bytes;
  const header = new Uint8Array(pixels);
  const tiff = new DataView(header.buffer);
  const u16 = (pos: number, value: number) => tiff.setUint16(pos, value, littleEndian);
  const u32 = (pos: number, value: number) => tiff.setUint32(pos, value, littleEndian);
  const planes = planar === 1 ? 1 : 3;
  const tags = [
    [256, 4, 1, width], [257, 4, 1, height], [258, 3, 3, 192], [259, 3, 1, 1], [262, 3, 1, 2],
    [273, 4, planes, planes === 1 ? pixels : 208], [277, 3, 1, 3], [278, 4, 1, height],
    [279, 4, planes, planes === 1 ? 3 * planeSize : 224], [284, 3, 1, planar], [339, 3, 3, 200],
  ];
  u16(0, littleEndian ? 0x4949 : 0x4d4d);
  u16(2, 42); u32(4, 8); u16(8, tags.length);
  for (const [i, [tag, type, count, value]] of tags.entries()) {
    const pos = 10 + i * 12;
    u16(pos, tag); u16(pos + 2, type); u32(pos + 4, count);
    if (type === 3 && count === 1) u16(pos + 8, value);
    else u32(pos + 8, value);
  }
  for (let band = 0; band < 3; band++) {
    u16(192 + 2 * band, bits); u16(200 + 2 * band, format);
    u32(208 + 4 * band, pixels + band * planeSize); u32(224 + 4 * band, planeSize);
  }
  await writeFile(path, header);
  await truncate(path, pixels + 3 * planeSize);
  const handle = await open(path, "r+");
  try {
    const points = [[-250, 0, 150], [0, 200, 0], [250, 400, -150]];
    for (const [x, point] of points.entries()) {
      for (const [band, value] of point.entries()) {
        const pos = (1999 * width + 111 + x) * bytes;
        const location = planar === 1 ? pos * 3 + band * bytes : band * planeSize + pos;
        const sample = new Uint8Array(bytes);
        const cell = new DataView(sample.buffer);
        if (format === 2) cell.setInt16(0, value, littleEndian);
        else cell.setFloat32(0, value / 16, littleEndian);
        await handle.write(sample, 0, bytes, pixels + location);
      }
    }
    const reads = vi.spyOn(handle, "read");
    const crop = await renderRasterView(handle, { mode: "window", bbox: [111, 1999, 114, 2000], bands: [3, 2, 1] });
    const lengths = (reads.mock.calls as readonly unknown[][]).map(call => Number(call[2]));
    expect(lengths.reduce((sum, length) => sum + length, 0)).toBeLessThan(8192);
    expect(Array.from(PNG.sync.read(crop.png).data)).toEqual([255, 0, 0, 255, 128, 128, 128, 255, 0, 255, 255, 255]);
    const truncated = new Uint8Array(4);
    new DataView(truncated.buffer).setUint32(0, 4, littleEndian);
    await handle.write(truncated, 0, 4, planes === 1 ? 10 + 8 * 12 + 8 : 224);
    await expect(renderRasterView(handle, { mode: "window", bbox: [111, 1999, 114, 2000] })).rejects.toThrow(/条带读取越界/);
  } finally { await handle.close(); }
});

it("draws clipped lines, filled polygons, geometry collections, raster masks, and grid lines safely", () => {
  const meta: ViewMetadata = { width: 10, height: 10, pixelWindow: [0, 0, 10, 10], bbox: [0, 0, 10, 10], crs: "EPSG:3857", frame: "projected" };
  const pixelMeta: ViewMetadata = { width: 10, height: 10, pixelWindow: [0, 0, 10, 10], bbox: [0, 0, 10, 10], crs: null, frame: "pixel" };
  const png = new PNG({ width: 10, height: 10, fill: true });
  png.data.fill(0);

  // 无 CRS 影像禁止叠加地理矢量
  expect(() =>
    drawVector(png, { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 1] } }] }, pixelMeta, "EPSG:4326", {}),
  ).toThrow("地理矢量无法叠加到无 CRS 的影像");

  // Polygon scanline fill + MultiPolygon + LineString out-of-bounds clip + GeometryCollection
  drawVector(
    png,
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [[[2, 2], [7, 2], [7, 7], [2, 7], [2, 2]]],
          },
        },
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "MultiPolygon",
            coordinates: [[[[8, 8], [9, 8], [9, 9], [8, 9], [8, 8]]]],
          },
        },
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "GeometryCollection",
            geometries: [
              { type: "LineString", coordinates: [[-5, 5], [15, 5]] },
              { type: "MultiLineString", coordinates: [[[0, 0], [9, 9]]] },
            ],
          },
        },
      ],
    },
    meta,
    "EPSG:3857",
    { color: "#ff0000", opacity: 1, fill: true },
  );
  // 填充区中心像素 (4,4) 已被着红色
  const centerIdx = (4 * 10 + 4) * 4;
  expect(png.data[centerIdx]).toBe(255);
  expect(png.data[centerIdx + 3]).toBeGreaterThan(0);

  // drawMask 同 CRS 与跨 CRS 叠加及框架不兼容拒绝
  const basePng = new PNG({ width: 4, height: 4, fill: true });
  basePng.data.fill(0);
  const maskPng = new PNG({ width: 2, height: 2, fill: true });
  maskPng.data.fill(255);
  const geoBase: ViewMetadata = { width: 4, height: 4, pixelWindow: [0, 0, 4, 4], bbox: [0, 0, 4, 4], crs: "EPSG:4326", frame: "geographic" };
  const projMask: ViewMetadata = { width: 2, height: 2, pixelWindow: [0, 0, 2, 2], bbox: [0, 0, 445278, 445640], crs: "EPSG:3857", frame: "projected" };
  drawMask(basePng, maskPng, geoBase, projMask, { color: "#00ff00", opacity: 1 });
  expect(Array.from(basePng.data.subarray(12 * 4 + 4, 12 * 4 + 8))).toEqual([0, 255, 0, 255]);
  expect(() => drawMask(basePng, maskPng, geoBase, pixelMeta, {})).toThrow("掩膜与原图坐标框架不兼容");

  // drawGrid 在 < 96x64 尺寸下绘虚线但不绘标签越界
  const gridPng = new PNG({ width: 20, height: 20, fill: true });
  gridPng.data.fill(0);
  drawGrid(gridPng, pixelMeta);
  expect(gridPng.data[(0 * 20 + 5) * 4 + 3]).toBeGreaterThan(0);
});

it("supports sar_db stretch, mask mode, sparse zero-offset strips, and rejects rotated transforms or unsupported predictors", async () => {
  // sar_db + mask mode
  const sarPath = join(dir, "sar.tif");
  await writeFile(sarPath, new Uint8Array(writeArrayBuffer(new Float32Array([1, 10, 100, 1000]), {
    width: 2, height: 2, GDAL_NODATA: "0",
  })));
  const sar = await renderRasterView(sarPath, { mode: "overview", stretch: "sar_db" });
  expect(sar.metadata).toMatchObject({ width: 2, height: 2 });
  const masked = await renderRasterView(sarPath, { mode: "overview", mask: true });
  expect(Array.from(PNG.sync.read(masked.png).data.subarray(0, 4))).toEqual([255, 255, 255, 255]);

  // 旋转 ModelTransformation 拒绝
  const rotPath = join(dir, "rot.tif");
  await writeFile(rotPath, new Uint8Array(writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), {
    width: 2, height: 2, ModelTransformation: [1, 0.5, 0, 0, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
  })));
  await expect(renderRasterView(rotPath, { mode: "overview" })).rejects.toThrow("旋转或倾斜影像需要先校正为北向上栅格");

  // 稀疏零偏移条带 (start=0, length=0) 读取为 nodata / 0（构造 1x2 分 2 条带、大尺寸绕过小图全读分支）
  const sparsePath = join(dir, "sparse.tif");
  const w = 4096, h = 4200, pxOffset = 256;
  const hdr = new Uint8Array(pxOffset);
  const dv = new DataView(hdr.buffer);
  const tags = [
    [256, 4, 1, w], [257, 4, 1, h], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1],
    [273, 4, 2, 200], [277, 3, 1, 1], [278, 4, 1, h / 2], [279, 4, 2, 208],
  ];
  dv.setUint16(0, 0x4949, true); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true); dv.setUint16(8, tags.length, true);
  tags.forEach(([tag, type, count, value], i) => {
    const p = 10 + i * 12;
    dv.setUint16(p, tag, true); dv.setUint16(p + 2, type, true); dv.setUint32(p + 4, count, true);
    if (type === 3 && count === 1) dv.setUint16(p + 8, value, true); else dv.setUint32(p + 8, value, true);
  });
  // strip 0: offset=0, length=0 (sparse); strip 1: offset=pxOffset, length=w*(h/2)
  dv.setUint32(200, 0, true); dv.setUint32(204, pxOffset, true);
  dv.setUint32(208, 0, true); dv.setUint32(212, w * (h / 2), true);
  await writeFile(sparsePath, hdr);
  await truncate(sparsePath, pxOffset + w * (h / 2));
  const sparseView = await renderRasterView(sparsePath, { mode: "window", bbox: [0, 0, 2, 1] });
  // 无 GDAL_NODATA 时稀疏零偏移条带读取为 0，经拉伸后输出不透明灰度 (128,128,128,255)
  expect(Array.from(PNG.sync.read(sparseView.png).data)).toEqual([128, 128, 128, 255, 128, 128, 128, 255]);

  // Predictor != 1 且超过单块阈值拒绝（修改标签 317 Predictor=2）
  const predPath = join(dir, "pred.tif");
  const predHdr = new Uint8Array(256);
  const pdv = new DataView(predHdr.buffer);
  const pTags = [
    [256, 4, 1, w], [257, 4, 1, h], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1],
    [273, 4, 1, 256], [277, 3, 1, 1], [278, 4, 1, h], [279, 4, 1, w * h], [317, 3, 1, 2],
  ];
  pdv.setUint16(0, 0x4949, true); pdv.setUint16(2, 42, true); pdv.setUint32(4, 8, true); pdv.setUint16(8, pTags.length, true);
  pTags.forEach(([tag, type, count, value], i) => {
    const p = 10 + i * 12;
    pdv.setUint16(p, tag, true); pdv.setUint16(p + 2, type, true); pdv.setUint32(p + 4, count, true);
    if (type === 3 && count === 1) pdv.setUint16(p + 8, value, true); else pdv.setUint32(p + 8, value, true);
  });
  await writeFile(predPath, predHdr);
  await truncate(predPath, 256 + w * h);
  await expect(renderRasterView(predPath, { mode: "overview", maxSize: 4 })).rejects.toThrow(/条带过大/);
});

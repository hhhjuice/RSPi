import { mkdtemp, open, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { writeArrayBuffer, type GeotiffWriterMetadata } from "geotiff";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bboxTransform, lookupEpsg, resolveCrs } from "../crs/index.js";
import { inspectRaster } from "../raster.js";
import { renderRasterView, reprojectBox, withTiff, type ViewMetadata, type ViewOptions } from "./index.js";
import { drawGrid, drawMask, drawVector } from "./overlay.js";
import { bandStats, encodePngFast, encodePreviewRgba } from "./samples.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "rspi-raster-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function decodePng(buf: Buffer) {
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20), idat: Buffer[] = [];
  for (let o = 8; o < buf.length; ) {
    const len = buf.readUInt32BE(o), type = buf.toString("ascii", o + 4, o + 8);
    expect(buf.readUInt32BE(o + 8 + len)).toBe(crc32(buf.subarray(o + 4, o + 8 + len)));
    if (type === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) data.set(raw.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  return { width, height, data };
}

async function tiff(extra: GeotiffWriterMetadata = {}, name = "data.tif") {
  const path = join(dir, name);
  await writeFile(path, new Uint8Array(writeArrayBuffer(new Uint8Array([0, 10, 20, 30, 40, 50, 60, 70]), {
    width: 4, height: 2, ModelTiepoint: [0, 0, 0, 110, 45, 0], ModelPixelScale: [0.5, 0.5, 0], GeographicTypeGeoKey: 4326, GDAL_NODATA: "0", ...extra,
  })));
  return path;
}

function buildIfd(size: number, tags: [number, number, number, number][], le = true) {
  const buf = new Uint8Array(size), dv = new DataView(buf.buffer);
  dv.setUint16(0, le ? 0x4949 : 0x4d4d, le); dv.setUint16(2, 42, le); dv.setUint32(4, 8, le); dv.setUint16(8, tags.length, le);
  tags.forEach(([tag, type, count, val], i) => { const p = 10 + i * 12; dv.setUint16(p, tag, le); dv.setUint16(p + 2, type, le); dv.setUint32(p + 4, count, le); if (type === 3 && count === 1) dv.setUint16(p + 8, val, le); else dv.setUint32(p + 8, val, le); });
  return { buf, dv };
}

it("renders transparent nodata, clips windows, handles PixelIsPoint/geocentric/unknown CRS, and rejects bad options", async () => {
  const p = await tiff();
  const ov = await renderRasterView(p, { mode: "overview" }), img = decodePng(ov.png);
  expect(ov.metadata).toMatchObject({ bbox: [110, 44, 112, 45], crs: "EPSG:4326", pixelWindow: [0, 0, 4, 2] });
  expect([img.width, img.height, img.data[3], img.data[7]]).toEqual([4, 2, 0, 255]);
  expect(img.data[4]).toBeLessThan(img.data[28]);
  expect((await renderRasterView(p, { mode: "window", bbox: [110.6, 43, 113, 44.8], maxSize: 2 })).metadata).toMatchObject({ width: 2, height: 1, bbox: [110.5, 44, 112, 45], pixelWindow: [1, 0, 3, 2] });
  expect((await renderRasterView(await tiff({ ModelTiepoint: [1, 1, 0, 110, 45, 0], GTRasterTypeGeoKey: 2 }, "pt.tif"), { mode: "overview" })).metadata.bbox).toEqual([109.25, 44.75, 111.25, 45.75]);
  const unk = await tiff({ ProjectedCSTypeGeoKey: 32767 }, "unk.tif");
  expect((await renderRasterView(unk, { mode: "window", bbox: [1, 0, 3, 1], bboxCrs: "pixel" })).metadata).toMatchObject({ crs: null, bbox: [1, 0, 3, 1], frame: "pixel", pixelWindow: [1, 0, 2, 1] });
  expect((await renderRasterView(await tiff({ GTModelTypeGeoKey: 3 }, "geoc.tif"), { mode: "overview" })).metadata).toMatchObject({ crs: null, frame: "pixel", bbox: [0, 0, 4, 2] });
  for (const [file, opt] of [[unk, { mode: "window", bbox: [110, 44, 112, 45], bboxCrs: "EPSG:4326" }], [p, { mode: "window", bbox: [1, 2, 3, 4] }], [p, { mode: "overview", maxSize: 20000 }], [p, { mode: "overview", bands: [3] }]] as [string, ViewOptions][]) {
    await expect(renderRasterView(file, opt)).rejects.toThrow();
  }
});

it.each([
  { name: "3857", extra: { ProjectedCSTypeGeoKey: 3857, GTModelTypeGeoKey: 1, ModelTiepoint: [0, 0, 0, 0, 100000, 0], ModelPixelScale: [50000, 50000, 0] }, bboxCrs: "EPSG:4326", bbox: [0, 0.45, 0.89, 0.89] as const, expected: { crs: "EPSG:3857", frame: "projected", pixelWindow: [0, 0, 2, 1], bbox: [0, 50000, 100000, 100000] } },
  { name: "4490", extra: { GeographicTypeGeoKey: 4490, GTModelTypeGeoKey: 2 }, bboxCrs: "epsg:4326", bbox: [110.6, 44.1, 111.4, 44.4] as const, expected: { crs: "EPSG:4490", frame: "geographic", pixelWindow: [1, 1, 2, 1], bbox: [110.5, 44, 111.5, 44.5] } },
  { name: "4547", extra: { ProjectedCSTypeGeoKey: 4547, GTModelTypeGeoKey: 1, ModelTiepoint: [0, 0, 0, 499800, 100, 0], ModelPixelScale: [100, 100, 0] }, bboxCrs: "EPSG:4326", bbox: [113.9995, -0.0003, 114.0005, 0.0003] as const, expected: { crs: "EPSG:4547", pixelWindow: [1, 0, 2, 2], bbox: [499900, -100, 500100, 100] } },
  { name: "3413", extra: { ModelTiepoint: [0, 0, 0, -50, 90, 0], ModelPixelScale: [2.5, 0.5, 0] }, bboxCrs: "EPSG:3413", bbox: [-1000, -60000, 1000, -55000] as const, expected: { crs: "EPSG:4326", pixelWindow: [1, 1, 2, 1], bbox: [-47.5, 89, -42.5, 89.5] } },
])("converts cross-CRS crop bounds ($name)", async ({ name, extra, bboxCrs, bbox, expected }) => {
  const { metadata } = await renderRasterView(await tiff(extra, `${name}.tif`), { mode: "window", bboxCrs, bbox });
  expect(metadata).toMatchObject(expected);
});

it.each([
  { extra: {}, opt: { mode: "window", bboxCrs: "EPSG:999999", bbox: [110.6, 44.1, 111.4, 44.4] } as const, msg: /EPSG:999999.*像素坐标/ },
  { extra: { ModelTiepoint: [0, 0, 0, -3, 54, 0] }, opt: { mode: "window", bboxCrs: "EPSG:27700", bbox: [428000, 442000, 429000, 443000] } as const, msg: /EPSG:27700.*EPSG:4326.*像素坐标/ },
  { extra: { ModelTiepoint: [0, 0, 0, 0, 50, 0] }, opt: { mode: "window", bboxCrs: "EPSG:4807", bbox: [0.1, 48.8, 0.2, 48.9] } as const, msg: /EPSG:4807.*角度单位/ },
  { extra: { ModelTransformation: [1, 0.5, 0, 0, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] }, opt: { mode: "overview" } as const, msg: /旋转或倾斜影像需要先校正为北向上栅格/ },
])("rejects unsupported CRS or rotated transform ($msg)", async ({ extra, opt, msg }) => {
  await expect(renderRasterView(await tiff(extra, "err.tif"), opt)).rejects.toThrow(msg);
});

it("handles polar interior bbox, band order, dark RGB, partial quantitative nodata, ExtraSamples, sar_db, and mask", async () => {
  // Polar EPSG:3413 raster straddling North Pole [0,0] reaches maxLat=90 and lon=[-180,180]
  const polar = await tiff({ ProjectedCSTypeGeoKey: 3413, GTModelTypeGeoKey: 1, ModelTiepoint: [0, 0, 0, -100000, 100000, 0], ModelPixelScale: [100000, 100000, 0] }, "polar.tif");
  const polarWgs = (await inspectRaster(polar)).spatial.bboxWgs84!;
  expect([polarWgs[0], polarWgs[2], polarWgs[3]]).toEqual([-180, 180, 90]);

  const rgbPath = join(dir, "rgb.tif");
  await writeFile(rgbPath, new Uint8Array(writeArrayBuffer(new Uint8Array([255, 0, 42, 0, 255, 42]), { width: 2, height: 1 })));
  expect(Array.from(decodePng((await renderRasterView(rgbPath, { mode: "overview", bands: [3, 2, 1] })).png).data)).toEqual([42, 0, 255, 255, 42, 255, 0, 255]);

  const darkPath = join(dir, "dark.tif");
  await writeFile(darkPath, new Uint8Array(writeArrayBuffer(new Uint8Array([0, 0, 0, 0, 35, 12, 255, 0, 0]), { width: 3, height: 1, GDAL_NODATA: "0" })));
  expect(Array.from(decodePng((await renderRasterView(darkPath, { mode: "overview" })).png).data)).toEqual([0, 0, 0, 0, 0, 35, 12, 255, 255, 0, 0, 255]);

  // Quantitative float partial-band nodata (-9999) is masked transparent rather than leaking into stretch
  const qPath = join(dir, "qnd.tif");
  await writeFile(qPath, new Uint8Array(writeArrayBuffer(new Float32Array([-9999, 100, 200, 100, 100, 200]), { width: 2, height: 1, SampleFormat: [3, 3, 3], BitsPerSample: [32, 32, 32], GDAL_NODATA: "-9999" })));
  expect(Array.from(decodePng((await renderRasterView(qPath, { mode: "overview", bands: [1, 2, 3] })).png).data)).toEqual([0, 0, 0, 0, 128, 128, 128, 255]);

  for (const [extra, exp] of [[2, [0, 25, 40, 64]], [1, [0, 100, 159, 64]]] as const) {
    const p = join(dir, `rgba-${extra}.tif`);
    await writeFile(p, new Uint8Array(writeArrayBuffer(new Uint8Array([0, 25, 40, 64, 255, 35, 20, 255]), { width: 2, height: 1, PhotometricInterpretation: 2, ExtraSamples: [extra] })));
    expect((await inspectRaster(p)).spectral.hasAlpha).toBe(true);
    expect(Array.from(decodePng((await renderRasterView(p, { mode: "overview" })).png).data)).toEqual([...exp, 255, 35, 20, 255]);
  }
  for (const [photometric, vals] of [[1, [120, 32768, 240, 65535]], [2, [30, 50, 70, 32768, 80, 90, 100, 65535]]] as const) {
    const p = join(dir, `cov-${photometric}.tif`);
    await writeFile(p, new Uint8Array(writeArrayBuffer(new Uint16Array(vals), { width: 2, height: 1, PhotometricInterpretation: photometric, ExtraSamples: [2] })));
    const px = decodePng((await renderRasterView(p, { mode: "overview" })).png).data;
    expect([px[3], px[7]]).toEqual([128, 255]);
  }
  const sarPath = join(dir, "sar.tif");
  await writeFile(sarPath, new Uint8Array(writeArrayBuffer(new Float32Array([1, 10, 100, 1000]), { width: 2, height: 2, GDAL_NODATA: "0" })));
  expect((await renderRasterView(sarPath, { mode: "overview", stretch: "sar_db" })).metadata).toMatchObject({ width: 2, height: 2 });
  expect(Array.from(decodePng((await renderRasterView(sarPath, { mode: "overview", mask: true })).png).data.subarray(0, 4))).toEqual([255, 255, 255, 255]);
});

it("reads sparse strips, oversized single strips, zero-offset sparse strips, and rejects compressed/predictor oversized strips", async () => {
  const path = join(dir, "large.tif"), size = 12000, offT = 128, cntT = offT + 4 * size, px = cntT + 4 * size;
  const { buf, dv } = buildIfd(px, [[256, 4, 1, size], [257, 4, 1, size], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1], [273, 4, size, offT], [277, 3, 1, 1], [278, 4, 1, 1], [279, 4, size, cntT]]);
  for (let i = 0; i < size; i++) { dv.setUint32(offT + 4 * i, px + i * size, true); dv.setUint32(cntT + 4 * i, size, true); }
  await writeFile(path, buf); await truncate(path, px + size * size);
  const ov = await renderRasterView(path, { mode: "overview", maxSize: 8 });
  expect(ov.metadata).toMatchObject({ width: 8, height: 8, pixelWindow: [0, 0, size, size] });
  expect(decodePng(ov.png).data.length).toBe(256);

  // Rewrite as single 144 MB strip, test sparse crop + compressed rejection
  dv.setUint32(10 + 7 * 12 + 8, size, true);
  for (const [i, v] of [[5, px], [8, size * size]]) { dv.setUint32(10 + i * 12 + 4, 1, true); dv.setUint32(10 + i * 12 + 8, v, true); }
  await writeFile(path, buf); await truncate(path, px + size * size);
  const h = await open(path, "r+");
  try {
    await h.write(Buffer.from([200, 20]), 0, 2, px + 10000 * size + 1000);
    expect(Array.from(decodePng((await renderRasterView(h, { mode: "window", bbox: [1000, 10000, 1002, 10001] })).png).data)).toEqual([255, 255, 255, 255, 0, 0, 0, 255]);
    expect((await renderRasterView(h, { mode: "overview", maxSize: 8 })).metadata).toMatchObject({ width: 8, height: 8 });
    const lzw = Buffer.alloc(4); lzw.writeUInt16LE(5); await h.write(lzw, 0, 4, 10 + 3 * 12 + 8);
    await expect(renderRasterView(h, { mode: "overview", maxSize: 8 })).rejects.toThrow(/条带过大/);
  } finally { await h.close(); }

  // Zero-offset sparse strip + Predictor != 1 rejection
  const w = 4096, ht = 4200, sp = join(dir, "sparse.tif");
  const { buf: sb, dv: sdv } = buildIfd(256, [[256, 4, 1, w], [257, 4, 1, ht], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1], [273, 4, 2, 200], [277, 3, 1, 1], [278, 4, 1, ht / 2], [279, 4, 2, 208]]);
  sdv.setUint32(204, 256, true); sdv.setUint32(212, w * (ht / 2), true);
  await writeFile(sp, sb); await truncate(sp, 256 + w * (ht / 2));
  expect(Array.from(decodePng((await renderRasterView(sp, { mode: "window", bbox: [0, 0, 2, 1] })).png).data)).toEqual([128, 128, 128, 255, 128, 128, 128, 255]);

  const pp = join(dir, "pred.tif");
  const { buf: pb } = buildIfd(256, [[256, 4, 1, w], [257, 4, 1, ht], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1], [273, 4, 1, 256], [277, 3, 1, 1], [278, 4, 1, ht], [279, 4, 1, w * ht], [317, 3, 1, 2]]);
  await writeFile(pp, pb); await truncate(pp, 256 + w * ht);
  await expect(renderRasterView(pp, { mode: "overview", maxSize: 4 })).rejects.toThrow(/条带过大/);
});

it.each([{ format: 2, bits: 16, planar: 1, le: true }, { format: 3, bits: 32, planar: 2, le: false }])("reads typed oversized strips (planar=$planar, le=$le)", async ({ format, bits, planar, le }) => {
  const path = join(dir, `mb-${planar}.tif`), w = 4096, ht = 2050, bytes = bits / 8, px = 256, planeSz = w * ht * bytes, planes = planar === 1 ? 1 : 3;
  const { buf, dv } = buildIfd(px, [[256, 4, 1, w], [257, 4, 1, ht], [258, 3, 3, 192], [259, 3, 1, 1], [262, 3, 1, 2], [273, 4, planes, planes === 1 ? px : 208], [277, 3, 1, 3], [278, 4, 1, ht], [279, 4, planes, planes === 1 ? 3 * planeSz : 224], [284, 3, 1, planar], [339, 3, 3, 200]], le);
  for (let b = 0; b < 3; b++) { dv.setUint16(192 + 2 * b, bits, le); dv.setUint16(200 + 2 * b, format, le); dv.setUint32(208 + 4 * b, px + b * planeSz, le); dv.setUint32(224 + 4 * b, planeSz, le); }
  await writeFile(path, buf); await truncate(path, px + 3 * planeSz);
  const handle = await open(path, "r+");
  try {
    for (const [x, pt] of [[-250, 0, 150], [0, 200, 0], [250, 400, -150]].entries()) for (const [b, v] of pt.entries()) {
      const sample = new Uint8Array(bytes), cell = new DataView(sample.buffer), pos = (1999 * w + 111 + x) * bytes;
      if (format === 2) cell.setInt16(0, v, le); else cell.setFloat32(0, v / 16, le);
      await handle.write(sample, 0, bytes, px + (planar === 1 ? pos * 3 + b * bytes : b * planeSz + pos));
    }
    const spy = vi.spyOn(handle, "read");
    const crop = await renderRasterView(handle, { mode: "window", bbox: [111, 1999, 114, 2000], bands: [3, 2, 1] });
    expect((spy.mock.calls as readonly unknown[][]).reduce((s, c) => s + Number(c[2]), 0)).toBeLessThan(8192);
    expect(Array.from(decodePng(crop.png).data)).toEqual([255, 0, 0, 255, 128, 128, 128, 255, 0, 255, 255, 255]);
    const trunc = new Uint8Array(4); new DataView(trunc.buffer).setUint32(0, 4, le);
    await handle.write(trunc, 0, 4, planes === 1 ? 10 + 8 * 12 + 8 : 224);
    await expect(renderRasterView(handle, { mode: "window", bbox: [111, 1999, 114, 2000] })).rejects.toThrow(/条带读取越界/);
  } finally { await handle.close(); }
});

it("draws clipped vectors (incl. pole-safe cross-CRS), masks (exact & 16x16 bilinear), and grid lines", () => {
  const mk = (w: number, h: number, fill = 0) => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(fill) });
  const meta: ViewMetadata = { width: 10, height: 10, pixelWindow: [0, 0, 10, 10], bbox: [0, 0, 10, 10], crs: "EPSG:3857", frame: "projected" };
  const pxMeta: ViewMetadata = { width: 10, height: 10, pixelWindow: [0, 0, 10, 10], bbox: [0, 0, 10, 10], crs: null, frame: "pixel" };
  const img = mk(10, 10);
  expect(() => drawVector(img, { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 1] } }] }, pxMeta, "EPSG:4326", {})).toThrow("地理矢量无法叠加到无 CRS 的影像");
  drawVector(img, { type: "FeatureCollection", features: [
    { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[2, 2], [7, 2], [7, 7], [2, 7], [2, 2]]] } },
    { type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: [[[[8, 8], [9, 8], [9, 9], [8, 9], [8, 8]]]] } },
    { type: "Feature", properties: {}, geometry: { type: "GeometryCollection", geometries: [{ type: "LineString", coordinates: [[-5, 5], [15, 5]] }, { type: "MultiLineString", coordinates: [[[0, 0], [9, 9]]] }] } },
  ] }, meta, "EPSG:3857", { color: "#ff0000", opacity: 1, fill: true });
  expect(img.data[(4 * 10 + 4) * 4]).toBe(255); expect(img.data[(4 * 10 + 4) * 4 + 3]).toBeGreaterThan(0);
  // Viewport-clip global WGS84 pole [0, 90] onto EPSG:3857 without crashing
  expect(() => drawVector(mk(10, 10), { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [0, 90] } }] }, { ...meta, bbox: [0, 0, 100000, 100000] }, "EPSG:4326", {})).not.toThrow();
  // drawMask small (4x4) and coarse-grid (64x64) cross-CRS + incompatible frame rejection
  const geoBase: ViewMetadata = { width: 4, height: 4, pixelWindow: [0, 0, 4, 4], bbox: [0, 0, 4, 4], crs: "EPSG:4326", frame: "geographic" };
  const projMask: ViewMetadata = { width: 2, height: 2, pixelWindow: [0, 0, 2, 2], bbox: [0, 0, 445278, 445640], crs: "EPSG:3857", frame: "projected" };
  const base4 = mk(4, 4); drawMask(base4, mk(2, 2, 255), geoBase, projMask, { color: "#00ff00", opacity: 1 });
  expect(Array.from(base4.data.subarray(12 * 4 + 4, 12 * 4 + 8))).toEqual([0, 255, 0, 255]);
  const base64 = mk(64, 64); drawMask(base64, mk(32, 32, 255), { ...geoBase, width: 64, height: 64 }, { ...projMask, width: 32, height: 32 }, { color: "#00ff00", opacity: 1 });
  expect(base64.data[(32 * 64 + 32) * 4 + 1]).toBe(255);
  expect(() => drawMask(base4, mk(2, 2, 255), geoBase, pxMeta, {})).toThrow("掩膜与原图坐标框架不兼容");
  const grid = mk(20, 20); drawGrid(grid, pxMeta); expect(grid.data[5 * 4 + 3]).toBeGreaterThan(0);
});

it("reprojects projected-to-3857 and cross-origin geographic boxes accurately, and rejects multi-GCP tiepoints as affine", async () => {
  // Beijing UTM (EPSG:32650) -> EPSG:3857 must NOT clamp meter Y to ±85.051129
  const bjBox = [440000, 4400000, 460000, 4420000] as const;
  const bj3857 = reprojectBox(bjBox, "EPSG:32650", "EPSG:3857");
  const tr = bboxTransform("EPSG:32650", "EPSG:3857");
  const corners = [[bjBox[0], bjBox[1]], [bjBox[0], bjBox[3]], [bjBox[2], bjBox[1]], [bjBox[2], bjBox[3]]].map((p) => tr(p));
  expect(bj3857[0]).toBeCloseTo(Math.min(...corners.map((c) => c[0])), 0);
  expect(bj3857[1]).toBeCloseTo(Math.min(...corners.map((c) => c[1])), 0);
  expect(bj3857[2]).toBeCloseTo(Math.max(...corners.map((c) => c[0])), 0);
  expect(bj3857[3]).toBeCloseTo(Math.max(...corners.map((c) => c[1])), 0);
  expect(bj3857[1]).toBeGreaterThan(4_800_000);

  // Geographic box straddling (0, 0) -> EPSG:3857 must clamp only lat (not overwrite meter X with [-180, 180])
  const cross3857 = reprojectBox([-10, -10, 10, 10], "EPSG:4326", "EPSG:3857");
  expect(cross3857[0]).toBeCloseTo(-1_113_194.9, 0);
  expect(cross3857[2]).toBeCloseTo(1_113_194.9, 0);
  const pole3857 = reprojectBox([-10, -90, 10, 90], "EPSG:4326", "EPSG:3857");
  expect(pole3857[0]).toBeCloseTo(-1_113_194.9, 0);
  expect(pole3857[2]).toBeCloseTo(1_113_194.9, 0);
  expect(pole3857[3]).toBeCloseTo(20_037_508.6, 0);

  // Geographic box straddling (0, 0) -> EPSG:32631 must keep UTM meter X intact
  const crossUtm = reprojectBox([-1, -1, 1, 1], "EPSG:4326", "EPSG:32631");
  expect(crossUtm[0]).toBeGreaterThan(50_000);
  expect(crossUtm[2]).toBeGreaterThan(250_000);

  // Multi-GCP ModelTiepoint (12 values != 6) must not be misread as north-up affine
  const gcp = await tiff({ ModelTiepoint: [0, 0, 0, 110, 45, 0, 4, 2, 0, 112, 44, 0] }, "gcp.tif");
  expect((await renderRasterView(gcp, { mode: "overview" })).metadata).toMatchObject({ crs: null, frame: "pixel", bbox: [0, 0, 4, 2] });
});

it("validates encodePngFast inputs, preserves uint32 nodata under float allocation, avoids alpha column aliasing, and stretches wide Float64", async () => {
  const valid = new Uint8Array(2 * 2 * 4).fill(200);
  expect(decodePng(encodePngFast(valid, 2, 2))).toMatchObject({ width: 2, height: 2 });
  for (const [buf, w, h, lvl] of [
    [valid, 0, 2, 1], [valid, 2, 0, 1], [valid, -1, 2, 1], [valid, 1.5, 2, 1], [valid, 16385, 1, 1],
    [new Uint8Array(15), 2, 2, 1], [valid, 2, 2, -1], [valid, 2, 2, 10], [valid, 2, 2, 1.5],
  ] as const) {
    expect(() => encodePngFast(buf, w, h, lvl)).toThrow();
  }

  // uint32 NoData = 4294967295 under needFloat (mask: true) must remain exact vs 4294967294
  const u32Path = join(dir, "u32.tif");
  await writeFile(u32Path, new Uint8Array(writeArrayBuffer(new Uint32Array([4294967295, 4294967294, 100, 200]), {
    width: 2, height: 2, SampleFormat: [1], BitsPerSample: [32], GDAL_NODATA: "4294967295",
  })));
  const u32Mask = decodePng((await renderRasterView(u32Path, { mode: "overview", mask: true })).png).data;
  expect([u32Mask[3], u32Mask[7], u32Mask[11], u32Mask[15]]).toEqual([0, 255, 255, 255]);

  // bandStats with alpha on 1024-wide image must scan all columns (no step-2 column aliasing)
  const w = 1024, h = 128, u16 = new Uint16Array(w * h), alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { u16[y * w + 1] = 100 + y; alpha[y * w + 1] = 255; }
  expect(bandStats(u16, null, alpha)).toMatchObject({ count: h, min: 100, max: 100 + h - 1 });

  // encodePreviewRgba handles Float64 span === Infinity via half-scaling + heterogeneous band dtypes
  const meta4: ViewMetadata = { width: 4, height: 1, pixelWindow: [0, 0, 4, 1], bbox: [0, 0, 4, 1], crs: null, frame: "pixel" };
  const wide = encodePreviewRgba([new Float64Array([-1e308, 0, 1e308, 1e308])], meta4, null, false);
  expect([wide[0], wide[4], wide[8], wide[3]]).toEqual([0, 128, 255, 255]);
  const mixed = encodePreviewRgba([new Uint8Array([0, 100, 200, 255]), new Float32Array([0, 0.5, 1, 1]), new Uint16Array([0, 500, 1000, 1000])], meta4, null, false);
  expect([mixed[4], mixed[5], mixed[6], mixed[7]]).toEqual([100, 128, 128, 255]);
});

it("deduplicates concurrent cold withTiff opens, survives in-place updates, and evicts without FD leaks", async () => {
  const f0 = await tiff({}, "cold.tif");
  const bases = await Promise.all(Array.from({ length: 16 }, () => withTiff(f0, async (_t, base) => base)));
  expect(new Set(bases).size).toBe(1);

  // Hold 12 distinct TIFFs concurrently (> 8 cache slots), then open 20 more sequentially and verify no unbounded FD growth
  const files = await Promise.all(Array.from({ length: 32 }, (_, i) => tiff({}, `pool-${i}.tif`)));
  const countFds = async () => { try { return (await readdir("/dev/fd")).length; } catch { return null; } };
  let releaseBusy!: () => void;
  const gate = new Promise<void>((r) => { releaseBusy = r; });
  let entered = 0, markEntered!: () => void;
  const allEntered = new Promise<void>((r) => { markEntered = r; });
  const busyAll = Promise.all(files.slice(0, 12).map((p) => withTiff(p, async (_t, base) => {
    if (++entered === 12) markEntered();
    await gate;
    return base.getWidth();
  })));
  await allEntered;
  releaseBusy();
  await busyAll;
  // Warm 8 slots with first batch, then cycle 20 more distinct files + file replacement while active
  for (const p of files.slice(0, 12)) await withTiff(p, async (_t, b) => b.getWidth());
  const fdMid = await countFds();
  for (const p of files.slice(12)) await withTiff(p, async (_t, b) => b.getWidth());
  const modPath = files[31];
  let holdDone!: () => void;
  const holdGate = new Promise<void>((r) => { holdDone = r; });
  let holdStarted!: () => void;
  const started = new Promise<void>((r) => { holdStarted = r; });
  const holder = withTiff(modPath, async (_t, b) => { holdStarted(); await holdGate; return b.getWidth(); });
  await started;
  await writeFile(modPath, new Uint8Array(writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), {
    width: 2, height: 2, ModelTiepoint: [0, 0, 0, 110, 45, 0], ModelPixelScale: [0.5, 0.5, 0], GeographicTypeGeoKey: 4326,
  })));
  expect(await withTiff(modPath, async (_t, b) => b.getWidth())).toBe(2);
  holdDone();
  expect(await holder).toBe(4);
  const fdAfter = await countFds();
  if (fdMid !== null && fdAfter !== null) expect(fdAfter - fdMid).toBeLessThanOrEqual(2);
});

it("rejects CRS prototype/function keys, normalizes tfCache keys, bounds caches, and protects polar drawMask / null-filtered drawVector", () => {
  for (const bad of ["toString", "constructor", "__proto__", "valueOf", "name", "length", "prototype"]) {
    expect(() => resolveCrs(bad)).toThrow();
  }
  expect(bboxTransform("epsg:4326", "EPSG:3857")).toBe(bboxTransform("EPSG:4326", "epsg:3857"));
  for (let code = 900001; code < 900600; code++) expect(lookupEpsg(String(code))).toEqual({ issue: "unknown" });

  // drawMask with global EPSG:4326 reaching ±90° onto EPSG:3857 must not wipe top 16px band with NaN
  const mk = (w: number, h: number, fill = 0) => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(fill) });
  const globalBase: ViewMetadata = { width: 64, height: 64, pixelWindow: [0, 0, 64, 64], bbox: [-180, -90, 180, 90], crs: "EPSG:4326", frame: "geographic" };
  const mercMask: ViewMetadata = { width: 32, height: 32, pixelWindow: [0, 0, 32, 32], bbox: [-20037508, -20037508, 20037508, 20037508], crs: "EPSG:3857", frame: "projected" };
  const globalCanvas = mk(64, 64);
  expect(() => drawMask(globalCanvas, mk(32, 32, 255), globalBase, mercMask, { color: "#00ff00", opacity: 1 })).not.toThrow();
  // Row 4 is lat ≈ 77.3°, inside top 16px block AND inside Web Mercator ±85.05°
  expect(globalCanvas.data[(4 * 64 + 32) * 4 + 1]).toBe(255);

  // drawVector closes polygon ring after dropping null pole vertex, and skips fill when <3 valid vertices remain
  const mercView: ViewMetadata = { width: 20, height: 20, pixelWindow: [0, 0, 20, 20], bbox: [0, 0, 2_000_000, 2_000_000], crs: "EPSG:3857", frame: "projected" };
  const vecCanvas = mk(20, 20);
  drawVector(vecCanvas, {
    type: "FeatureCollection",
    features: [
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[0, 90], [2, 2], [14, 2], [8, 14], [0, 90]]] } },
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[0, 90], [1, 1], [2, 1], [0, 90]]] } },
    ],
  }, mercView, "EPSG:4326", { color: "#ff0000", opacity: 1, fill: true });
  // Interior of triangle (lon ~8°, lat ~6° -> x ~890km -> px ~9, y ~670km -> py ~13) must be filled; outside right edge (px 19, py 13) must stay empty
  expect(vecCanvas.data[(13 * 20 + 9) * 4]).toBe(255);
  expect(vecCanvas.data[(13 * 20 + 19) * 4 + 3]).toBe(0);
});

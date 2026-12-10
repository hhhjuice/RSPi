import type { GeoTIFFImage } from "geotiff";
import type { GeoAsset } from "@rspi/protocol";
import { overviewLevel, reprojectBox, viewExtent, withTiff, type ViewMetadata, type ViewOptions } from "./view/index.js";
import { bandStats, readAlphaBand, readSamples, type SampleArray } from "./view/samples.js";

async function tileRange(image: GeoTIFFImage) {
  if (!image.isTiled) return;
  const count = Math.ceil(image.getWidth() / image.getTileWidth()) * Math.ceil(image.getHeight() / image.getTileHeight()) * (image.planarConfiguration === 2 ? image.getSamplesPerPixel() : 1);
  if (!Number.isSafeInteger(count) || count < 1) return;
  const tags = image.getFileDirectory(); let first = 0, end = 0;
  for (const idx of new Set([0, Math.floor(count / 2), count - 1])) {
    const off = Number(await tags.loadValueIndexed("TileOffsets", idx)), sz = Number(await tags.loadValueIndexed("TileByteCounts", idx));
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(off + sz) || !sz || off < end || off <= 0 || off + sz > image.source.fileSize!) return;
    if (idx === 0) first = off; end = off + sz;
  }
  return { first, end };
}

export async function inspectRaster(path: string) {
  return withTiff(path, async (tiff, image, fileSize) => {
    const n = image.getSamplesPerPixel(); if (n < 1 || n > 1024) throw Error("无效波段数");
    const sample = viewExtent(image, { mode: "overview", maxSize: 64 }), [, , width, height] = sample.pixelWindow, overviewLevels: number[][] = [];
    let level = image, prevTiles = await tileRange(image), ordered = !!prevTiles && tiff.firstIFDOffset < 16384, lastDir = tiff.firstIFDOffset;
    for (let i = 1; i < 32 && level.getFileDirectory().nextIFDByteOffset; i++) {
      const prev = level, nextDir = prev.getFileDirectory().nextIFDByteOffset;
      ordered &&= lastDir < nextDir; lastDir = nextDir; level = await tiff.getImage(i);
      const tags = level.getFileDirectory();
      if (tags.getValue("NewSubfileType") === 1 || tags.getValue("SubfileType") === 2) {
        overviewLevels.push([level.getWidth(), level.getHeight()]); const r = await tileRange(level);
        ordered &&= !!r && !!prevTiles && r.end <= prevTiles.first && r.first > lastDir && level.getWidth() <= prev.getWidth() && level.getHeight() <= prev.getHeight(); prevTiles = r;
      } else ordered = false;
    }
    let bboxWgs84: [number, number, number, number] | undefined;
    if (sample.crs) try { bboxWgs84 = [...reprojectBox(sample.bbox, sample.crs, "EPSG:4326")]; } catch { /* offline */ }
    const layout = await tiff.getGhostValues();
    const isCog = image.isTiled && layout?.KNOWN_INCOMPATIBLE_EDITION !== "YES" && (layout?.LAYOUT === "IFDS_BEFORE_DATA" || (ordered && overviewLevels.length > 0 && !level.getFileDirectory().nextIFDByteOffset));
    let bpp = 0; for (let i = 0; i < n; i++) bpp += Math.ceil(image.getBitsPerSample(i) / 8);
    const nodata = image.getGDALNoData(), prefix = ["", "uint", "int", "float"][image.getSampleFormat(0)] ?? "bits";
    const spatial: GeoAsset["spatial"] = { frame: sample.frame, crs: sample.crs, width, height, bbox: [...sample.bbox], bboxWgs84, pixelSize: [(sample.bbox[2] - sample.bbox[0]) / width, (sample.bbox[3] - sample.bbox[1]) / height], fileSize, blockBytes: image.getTileWidth() * image.getTileHeight() * bpp, isCog, overviewLevels };
    const spectral: GeoAsset["spectral"] = { bandCount: n, dtype: prefix + image.getBitsPerSample(0), hasAlpha: Boolean(await readAlphaBand(image)), nodata };
    const channels = await readSamples(await overviewLevel(tiff, image, sample.width, sample.height), image, sample, n >= 3 ? [0, 1, 2] : [0]);
    if (image.getBitsPerSample(0) !== 8) spectral.displayRanges = channels.map((b) => { const s = bandStats(b, nodata); return s.quantiles && s.quantiles[0] < s.quantiles[2] ? [s.quantiles[0], s.quantiles[2]] : null; });
    let valid = 0; for (let i = 0; i < channels[0].length; i++) if (Number.isFinite(channels[0][i]) && channels[0][i] !== nodata) valid++;
    spectral.validRatio = valid / channels[0].length;
    return { spatial, spectral };
  });
}

export async function samplesFor(path: string, options: ViewOptions, bands: number[] | undefined, maxPixels?: number, needFloat = false) {
  return withTiff(path, async (tiff, image) => {
    const metadata = viewExtent(image, options);
    if (maxPixels && !options.maxSize) { metadata.width = metadata.pixelWindow[2]; metadata.height = metadata.pixelWindow[3]; }
    if (maxPixels && metadata.width * metadata.height > maxPixels) throw Error("运算超过像元上限，请缩小窗口或指定 maxSize");
    const spp = image.getSamplesPerPixel(), indices = bands ?? Array.from({ length: spp }, (_, i) => i + 1);
    if (!indices.length || indices.length > 32 || indices.some((i) => !Number.isInteger(i) || i < 1 || i > spp)) throw Error("请选择有效波段（从 1 开始，每次最多 32 个）");
    const level = maxPixels || options.mode === "window" ? image : await overviewLevel(tiff, image, metadata.width, metadata.height);
    return { metadata, data: await readSamples(level, image, metadata, indices.map((i) => i - 1), needFloat), bands: indices, nodata: image.getGDALNoData() };
  });
}

export { bandStats as statistics } from "./view/samples.js";
export const indexNames = ["NDVI", "NDWI", "MNDWI", "NDBI", "EVI", "SAVI"] as const;
export type IndexName = (typeof indexNames)[number];

export function calculateIndex(name: IndexName, data: SampleArray[], nodata: number | null, scale: number) {
  if (!(scale > 0) || !Number.isFinite(scale)) throw Error("反射率比例必须大于零");
  const isEvi = name === "EVI"; if (data.length !== (isEvi ? 3 : 2)) throw Error("请按指数定义提供对应波段，EVI 需要 NIR、Red、Blue");
  const b0 = data[0], b1 = data[1], b2 = isEvi ? data[2] : undefined, out = new Float32Array(b0.length), offset = name === "SAVI" ? 0.5 : 0, gain = isEvi ? 2.5 : name === "SAVI" ? 1.5 : 1, hasNd = nodata !== null && Number.isFinite(nodata);
  for (let i = 0; i < out.length; i++) {
    const r0 = b0[i], r1 = b1[i], r2 = b2 ? b2[i] : 0;
    if (!Number.isFinite(r0) || !Number.isFinite(r1) || (b2 && !Number.isFinite(r2)) || (hasNd && (r0 === nodata || r1 === nodata || (b2 && r2 === nodata)))) { out[i] = NaN; continue; }
    const a = r0 * scale, b = r1 * scale, denom = isEvi ? a + 6 * b - 7.5 * r2 * scale + 1 : a + b + offset;
    out[i] = Math.abs(denom) < 1e-6 ? NaN : (gain * (a - b)) / denom;
  }
  return out;
}

const HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function writeIndex(data: Float32Array, view: ViewMetadata): Buffer {
  const { width, height, crs, bbox, frame } = view;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || data.length !== width * height) {
    throw Error("指数输出尺寸与数据长度不匹配");
  }
  const byteLen = data.byteLength, hdr = 296;
  if (hdr + byteLen > 0xffffffff) throw Error("指数输出超过 TIFF 大小上限");
  const out = Buffer.allocUnsafe(hdr + byteLen);
  out.fill(0, 0, hdr); out.write("II", 0, "ascii"); out.writeUInt16LE(42, 2); out.writeUInt32LE(8, 4);
  const isProj = frame === "projected", code = crs ? Number(crs.slice(5)) : 32767;
  [1, 1, 0, 3, 1024, 0, 1, isProj ? 1 : crs ? 2 : 32767, 1025, 0, 1, 1, isProj ? 3072 : 2048, 0, 1, code].forEach((v, i) => out.writeUInt16LE(v, 264 + i * 2));
  out.writeDoubleLE((bbox[2] - bbox[0]) / width, 192); out.writeDoubleLE((bbox[3] - bbox[1]) / height, 200);
  out.writeDoubleLE(bbox[0], 240); out.writeDoubleLE(crs ? bbox[3] : bbox[1], 248);
  const tags: [number, number, number, number][] = [[256, 4, 1, width], [257, 4, 1, height], [258, 3, 1, 32], [259, 3, 1, 1], [262, 3, 1, 1], [273, 4, 1, hdr], [277, 3, 1, 1], [278, 4, 1, height], [279, 4, 1, byteLen], [339, 3, 1, 3], [33550, 12, 3, 192], [33922, 12, 6, 216], [34735, 3, 16, 264], [42113, 2, 4, 0]];
  out.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, type, count, val], i) => {
    const p = 10 + i * 12;
    out.writeUInt16LE(tag, p); out.writeUInt16LE(type, p + 2); out.writeUInt32LE(count, p + 4);
    if (tag === 42113) out.write("nan\0", p + 8, 4, "ascii");
    else if (type === 3 && count === 1) out.writeUInt16LE(val, p + 8);
    else out.writeUInt32LE(val, p + 8);
  });
  if (HOST_LE) out.set(new Uint8Array(data.buffer, data.byteOffset, byteLen), hdr);
  else { const dv = new DataView(out.buffer, out.byteOffset + hdr, byteLen); for (let i = 0; i < data.length; i++) dv.setFloat32(i * 4, data[i], true); }
  return out;
}

import { crc32, deflateSync } from "node:zlib";
import type { GeoTIFFImage } from "geotiff";
import type { ViewMetadata } from "./index.js";

export const maxBlockBytes = 16 * 1024 * 1024;
export type SampleArray = Uint8Array | Uint16Array | Int16Array | Float32Array | Float64Array;
const HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1, PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), MAX_PNG_DIM = 16384;
const chunk = (type: string, data: Uint8Array) => {
  if (data.length > 0x7fffffff) throw new Error("PNG 数据块超出长度上限");
  const b = Buffer.allocUnsafe(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 4, "ascii"); b.set(data, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length); return b;
};
const IEND = chunk("IEND", Buffer.alloc(0));

export function encodePngFast(rgba: Uint8Array, width: number, height: number, level = 1): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_PNG_DIM || height > MAX_PNG_DIM) throw new Error("PNG 宽高必须为 1 到 16384 之间的整数");
  if (!Number.isInteger(level) || level < 0 || level > 9) throw new Error("PNG 压缩级别必须为 0 到 9 之间的整数");
  const stride = width * 4;
  if (rgba.byteLength < stride * height) throw new Error("RGBA 缓冲区长度小于影像尺寸");
  const raw = Buffer.allocUnsafe((stride + 1) * height), ihdr = Buffer.alloc(13);
  for (let y = 0; y < height; y++) { const d = y * (stride + 1); raw[d] = 0; raw.set(rgba.subarray(y * stride, (y + 1) * stride), d + 1); }
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level })), IEND]);
}

export async function readAlphaBand(image: GeoTIFFImage) {
  const extras = await image.getFileDirectory().loadValue("ExtraSamples"); if (!extras) return;
  const idx = Array.from(extras).findIndex((t) => t === 1 || t === 2), colorBands = image.getSamplesPerPixel() - extras.length;
  if (idx < 0 || colorBands < 1) return;
  const band = colorBands + idx, fmt = image.getSampleFormat(band), bits = image.getBitsPerSample(band);
  return { band, colorBands, max: fmt === 3 ? 1 : 2 ** (fmt === 2 ? bits - 1 : bits) - 1, associated: extras[idx] === 1 };
}

const allocBand = (img: GeoTIFFImage, b: number, len: number, flt: boolean): SampleArray => {
  const bits = img.getBitsPerSample(b), fmt = img.getSampleFormat(b);
  if (flt) return bits < 32 || (fmt === 3 && bits === 32) ? new Float32Array(len) : new Float64Array(len);
  return fmt === 1 && bits === 8 ? new Uint8Array(len) : fmt === 1 && bits === 16 ? new Uint16Array(len) : fmt === 2 && bits === 16 ? new Int16Array(len) : fmt === 3 && bits === 32 ? new Float32Array(len) : new Float64Array(len);
};

interface AxisGroup { src: number[]; out: number[] }
function axisGroups(origin: number, span: number, count: number, block: number, ratio: number, len: number): AxisGroup[] {
  const groups = new Map<number, AxisGroup>();
  for (let i = 0; i < count; i++) {
    const s = Math.min(len - 1, Math.floor((origin + ((i + 0.5) * span) / count) * ratio)), k = Math.floor(s / block);
    const g = groups.get(k) ?? { src: [], out: [] }; if (!groups.has(k)) groups.set(k, g); g.src.push(s); g.out.push(i);
  }
  return [...groups.values()];
}

async function readRawStrips(image: GeoTIFFImage, rows: AxisGroup[], cols: AxisGroup, outW: number, samples: number[], out: SampleArray[]) {
  const tags = image.getFileDirectory(), spp = image.getSamplesPerPixel(), sizes = Array.from({ length: spp }, (_, i) => image.getBitsPerSample(i));
  if (image.isTiled || (tags.getValue("Compression") ?? 1) !== 1 || (await tags.loadValue("Predictor") ?? 1) !== 1 || (await tags.loadValue("FillOrder") ?? 1) !== 1 ||
      ![0, 1, 2, 3].includes(tags.getValue("PhotometricInterpretation") ?? 1) || sizes.some((b) => ![8, 16, 32, 64].includes(b))) throw new Error("GeoTIFF 单个瓦片或条带过大，请生成金字塔或较小的条带");
  let pxBytes = 0; const bandOff = sizes.map((b) => { const o = pxBytes; pxBytes += b / 8; return o; });
  const planar = image.planarConfiguration === 2, planes = planar ? [...new Set(samples)] : [0], tileH = image.getTileHeight(), imgW = image.getWidth();
  const stripsPerPlane = Math.ceil(image.getHeight() / tileH), fileSize = image.source.fileSize!, sparseVal = image.getGDALNoData() ?? 0, readers = samples.map((b) => image.getReaderForSample(b)), rowCount = rows.reduce((n, r) => n + r.src.length, 0);
  for (const plane of planes) {
    const stride = planar ? sizes[plane] / 8 : pxBytes, rowBytes = imgW * stride, chs = samples.map((band, idx) => ({ band, idx })).filter(({ band }) => !planar || plane === band), runs: AxisGroup[] = [];
    for (let i = 0; i < cols.src.length; i++) { const p = runs.at(-1); if (p && (cols.src[i] - p.src[0] + 1) * stride <= 256 * 1024) { p.src.push(cols.src[i]); p.out.push(cols.out[i]); } else runs.push({ src: [cols.src[i]], out: [cols.out[i]] }); }
    if (runs.length * rowCount * planes.length > 65536) throw new Error("采样位置过于分散，请降低输出尺寸或缩小视窗");
    const u16Fast = !planar && image.littleEndian === HOST_LE && sizes.every((b) => b === 16) && chs.every(({ band }) => image.getSampleFormat(band) === 1);
    for (const row of rows) {
      const strip = Math.floor(row.src[0] / tileH), idx = plane * stripsPerPlane + strip;
      const start = Number(await tags.loadValueIndexed("StripOffsets", idx)), length = Number(await tags.loadValueIndexed("StripByteCounts", idx));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0 || (start === 0 && length > 0) || !Number.isSafeInteger(start + length) || start + length > fileSize) throw new Error("GeoTIFF 条带范围无效");
      const dense = runs.length === 1 && row.src.length > 1 && rowBytes <= 65536 && (row.src[1] - row.src[0]) * rowBytes <= 65536;
      for (let ri = 0, rEnd = 0; ri < row.src.length; ri = rEnd) {
        rEnd = ri + 1; if (dense && (length || start)) while (rEnd < row.src.length && (row.src[rEnd] - row.src[ri] + 1) * rowBytes <= 4 * 1024 * 1024) rEnd++;
        const firstY = row.src[ri], slab = rEnd - ri > 1;
        for (const run of runs) {
          const firstX = run.src[0], from = (firstY - strip * tileH) * rowBytes + (slab ? 0 : firstX * stride), bytes = slab ? (row.src[rEnd - 1] - firstY + 1) * rowBytes : (run.src.at(-1)! - firstX + 1) * stride;
          let buf: ArrayBufferLike | undefined;
          if (length || start) { if (!Number.isSafeInteger(from + bytes) || from + bytes > length) throw new Error("GeoTIFF 条带读取越界"); buf = (await image.source.fetchSlice({ offset: start + from, length: bytes })).data; }
          if (buf && u16Fast && buf.byteLength % 2 === 0) {
            const u16 = new Uint16Array(buf), sx = run.src, ox = run.out, xn = sx.length, c0 = chs[0], c1 = chs[1], c2 = chs[2], o0 = out[c0.idx], o1 = c1 && out[c1.idx], o2 = c2 && out[c2.idx];
            for (let r = ri; r < rEnd; r++) {
              const outRow = row.out[r] * outW, baseU = (slab ? (row.src[r] - firstY) * rowBytes : -firstX * stride) >> 1;
              if (chs.length === 3) for (let xi = 0; xi < xn; xi++) { const cell = baseU + sx[xi] * spp, to = outRow + ox[xi]; o0[to] = u16[cell + c0.band]; o1![to] = u16[cell + c1.band]; o2![to] = u16[cell + c2.band]; }
              else if (chs.length === 2) for (let xi = 0; xi < xn; xi++) { const cell = baseU + sx[xi] * spp, to = outRow + ox[xi]; o0[to] = u16[cell + c0.band]; o1![to] = u16[cell + c1.band]; }
              else for (let xi = 0; xi < xn; xi++) { const cell = baseU + sx[xi] * spp, to = outRow + ox[xi]; for (let k = 0; k < chs.length; k++) out[chs[k].idx][to] = u16[cell + chs[k].band]; }
            }
          } else {
            const view = buf ? new DataView(buf) : undefined;
            for (let r = ri; r < rEnd; r++) for (let xi = 0, outRow = row.out[r] * outW, baseB = slab ? (row.src[r] - firstY) * rowBytes : -firstX * stride; xi < run.src.length; xi++) {
              const to = outRow + run.out[xi], off = baseB + run.src[xi] * stride;
              for (let k = 0; k < chs.length; k++) out[chs[k].idx][to] = view ? readers[chs[k].idx].call(view, off + (planar ? 0 : bandOff[chs[k].band]), image.littleEndian) : sparseVal;
            }
          }
        }
      }
    }
  }
}

export async function readSamples(image: GeoTIFFImage, base: GeoTIFFImage, view: ViewMetadata, samples: number[], needFloat = false) {
  const tileW = image.getTileWidth(), tileH = image.getTileHeight(), ch = image.getSamplesPerPixel();
  if (ch < 1 || ch > 1024) throw new Error("无效的波段数");
  let pxBytes = 0; for (let i = 0; i < ch; i++) pxBytes += Math.max(1, Math.ceil(image.getBitsPerSample(i) / 8));
  if (!Number.isSafeInteger(tileW * tileH * pxBytes) || tileW < 1 || tileH < 1) throw new Error("GeoTIFF 单个瓦片或条带过大，请生成金字塔或较小的条带");
  const [x, y, w, h] = view.pixelWindow, cols = axisGroups(x, w, view.width, tileW, image.getWidth() / base.getWidth(), image.getWidth()), rows = axisGroups(y, h, view.height, tileH, image.getHeight() / base.getHeight(), image.getHeight());
  if (rows.length * cols.length > 65536) throw new Error("请求涉及过多分块，请缩小范围或生成概览层");
  const data = samples.map((b) => allocBand(image, b, view.width * view.height, needFloat));
  if (tileW * tileH * pxBytes > maxBlockBytes) { await readRawStrips(image, rows, cols[0], view.width, samples, data); return data; }
  for (const row of rows) for (const col of cols) {
    const l = col.src[0], t = row.src[0], r = col.src.at(-1)! + 1, bt = row.src.at(-1)! + 1;
    const tile = (await image.readRasters({ window: [l, t, r, bt], samples, interleave: false })) as ArrayLike<number>[];
    for (let yi = 0; yi < row.src.length; yi++) { const fRow = (row.src[yi] - t) * (r - l), tRow = row.out[yi] * view.width; for (let xi = 0; xi < col.src.length; xi++) for (let c = 0; c < samples.length; c++) data[c][tRow + col.out[xi]] = tile[c][fRow + col.src[xi] - l]; }
  }
  return data;
}

const histBins = new Uint32Array(65536);
const qTargets = (n: number, spread: boolean) => spread ? [Math.floor((n - 1) * 0.02), Math.round((n - 1) * 0.5), Math.ceil((n - 1) * 0.98)] : [0.02, 0.5, 0.98].map((p) => Math.round((n - 1) * p));

export function bandStats(values: ArrayLike<number>, nodata: number | null, alpha?: Uint8Array) {
  if (values instanceof Uint8Array || values instanceof Uint16Array) {
    const cap = values instanceof Uint8Array ? 256 : 65536; histBins.fill(0, 0, cap);
    if (alpha) { for (let i = 0; i < values.length; i++) if (alpha[i]) histBins[values[i]]++; }
    else { for (let i = 0; i < values.length; i++) histBins[values[i]]++; if (nodata !== null && Number.isInteger(nodata) && nodata >= 0 && nodata < cap) histBins[nodata] = 0; }
    let count = 0, sum = 0, min = -1, max = -1;
    for (let v = 0; v < cap; v++) { const c = histBins[v]; if (!c) continue; if (min < 0) min = v; max = v; count += c; sum += v * c; }
    if (!count) return { count };
    const qT = qTargets(count, !!alpha), quantiles = [min, min, max], histogram = new Array<number>(16).fill(0), sc = max > min ? 16 / (max - min) : 0;
    for (let v = min, acc = 0, qi = 0; v <= max; v++) { const c = histBins[v]; if (!c) continue; if (!alpha) histogram[sc ? Math.min(15, ((v - min) * sc) | 0) : 0] += c; acc += c; while (qi < 3 && acc > qT[qi]) quantiles[qi++] = v; }
    return { count, min, max, mean: sum / count, quantiles, histogram };
  }
  let min = Infinity, max = -Infinity, sum = 0, count = 0, sLen = 0;
  const step = Math.max(1, Math.ceil(values.length / 65536)), sample = new Float64Array(Math.min(values.length, 65536));
  for (let i = 0; i < values.length; i++) { const v = values[i]; if (alpha ? !alpha[i] : !Number.isFinite(v) || v === nodata) continue; if (count++ % step === 0 && sLen < sample.length) sample[sLen++] = v; if (v < min) min = v; if (v > max) max = v; sum += v; }
  if (!count) return { count };
  const sorted = sample.subarray(0, sLen).sort(), histogram = new Array<number>(16).fill(0);
  if (!alpha) { const span = max - min, half = !Number.isFinite(span), inv = max === min ? 0 : half ? 16 / (max * 0.5 - min * 0.5) : 16 / span; for (let i = 0; i < values.length; i++) { const v = values[i]; if (Number.isFinite(v) && v !== nodata) { const b = inv ? Math.floor((half ? v * 0.5 - min * 0.5 : v - min) * inv) : 0; histogram[b < 0 ? 0 : b > 15 ? 15 : b]++; } } }
  return { count, min, max, mean: sum / count, quantiles: qTargets(sLen, !!alpha).map((i) => sorted[i]), histogram };
}

export function encodePreviewRgba(data: SampleArray[], view: ViewMetadata, nodata: number | null, nativeRgb: boolean, alphaSamples?: SampleArray, categorical = false): Buffer {
  const n = view.width * view.height, rgba = Buffer.alloc(n * 4), alpha = new Uint8Array(n), bCount = data.length, hasNd = nodata !== null && Number.isFinite(nodata);
  const allInt = data.every((b) => b instanceof Uint8Array || b instanceof Uint16Array || b instanceof Int16Array);
  if (allInt && !hasNd && !alphaSamples) alpha.fill(255);
  else for (let i = 0; i < n; i++) {
    let finite = true, allNd = hasNd, anyNd = false;
    for (let c = 0; c < bCount; c++) { const v = data[c][i]; if (!allInt && !Number.isFinite(v)) { finite = false; break; } if (hasNd) { if (v === nodata) anyNd = true; else allNd = false; } }
    if (finite && !(nativeRgb ? allNd : anyNd)) alpha[i] = alphaSamples ? alphaSamples[i] : 255;
  }
  const st = nativeRgb || categorical ? [] : data.map((band) => {
    const s = bandStats(band, nodata, alpha), useQ = s.quantiles && s.quantiles[2] > s.quantiles[0], a = useQ ? s.quantiles![0] : (s.min ?? 0), b = useQ ? s.quantiles![2] : (s.max ?? 0);
    if (band instanceof Uint8Array || band instanceof Uint16Array) {
      const lut = new Uint8Array(band instanceof Uint8Array ? 256 : 65536);
      if (b > a) { for (let v = a; v <= b; v++) lut[v] = Math.round((255 * (v - a)) / (b - a)); lut.fill(255, b + 1); } else lut.fill(128);
      return { lut, a, span: 0, half: false };
    }
    const rawSpan = b > a ? b - a : 0, half = !Number.isFinite(rawSpan);
    return { lut: undefined, a, span: half ? b * 0.5 - a * 0.5 : rawSpan, half };
  });
  const b0 = data[0], b1 = bCount === 1 ? b0 : data[1], b2 = bCount === 1 ? b0 : data[2];
  if (HOST_LE && !categorical && !nativeRgb && rgba.byteOffset % 4 === 0 && st.length > 0 && st.every((s) => s.lut)) {
    const l0 = st[0].lut!, l1 = bCount === 1 ? l0 : st[1].lut!, l2 = bCount === 1 ? l0 : st[2].lut!, rgba32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    for (let i = 0; i < n; i++) { const a = alpha[i]; if (a) rgba32[i] = ((a << 24) | (l2[b2[i]] << 16) | (l1[b1[i]] << 8) | l0[b0[i]]) >>> 0; }
    return rgba;
  }
  const map = (c: number, v: number) => {
    const s = st[c];
    if (s.lut) return s.lut[v];
    if (!s.span) return 128;
    const num = s.half ? v * 0.5 - s.a * 0.5 : v - s.a;
    return Math.max(0, Math.min(255, Math.round(255 * (num / s.span))));
  };
  for (let i = 0; i < n; i++) {
    if (!alpha[i]) continue; const p = i << 2;
    if (categorical) { const c = categoryColor(b0[i]); rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2]; }
    else if (nativeRgb) { rgba[p] = Math.min(255, Math.round(b0[i])); rgba[p + 1] = Math.min(255, Math.round(b1[i])); rgba[p + 2] = Math.min(255, Math.round(b2[i])); }
    else if (bCount === 1) { const g = map(0, b0[i]); rgba[p] = g; rgba[p + 1] = g; rgba[p + 2] = g; }
    else { rgba[p] = map(0, b0[i]); rgba[p + 1] = map(1, b1[i]); rgba[p + 2] = map(2, b2[i]); }
    rgba[p + 3] = alpha[i];
  }
  return rgba;
}

const palette = [[41, 47, 56], [45, 140, 210], [76, 176, 107], [232, 159, 61], [206, 90, 104], [140, 104, 190], [68, 179, 175], [225, 206, 111], [178, 127, 95], [180, 166, 195]];
export const categoryColor = (value: number) => palette[((Math.trunc(value) % 10) + 10) % 10];

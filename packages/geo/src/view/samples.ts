import type { GeoTIFFImage } from "geotiff";
import { PNG } from "pngjs";
import type { ViewMetadata } from "./index.js";

// Keep at most one native tile/strip and the downsampled output in memory.
export const maxBlockBytes = 16 * 1024 * 1024;

export async function readAlphaBand(image: GeoTIFFImage) {
  const extras = await image.getFileDirectory().loadValue("ExtraSamples");
  if (!extras) return;
  const index = Array.from(extras).findIndex(type => type === 1 || type === 2);
  const colorBands = image.getSamplesPerPixel() - extras.length;
  if (index < 0 || colorBands < 1) return;
  const band = colorBands + index;
  const format = image.getSampleFormat(band);
  const bits = image.getBitsPerSample(band);
  const max = format === 3 ? 1 : 2 ** (format === 2 ? bits - 1 : bits) - 1;
  return { band, colorBands, max, associated: extras[index] === 1 };
}

interface SamplePoint { source: number; output: number }

function axisGroups(origin: number, span: number, count: number, block: number, ratio: number, length: number) {
  const groups = new Map<number, SamplePoint[]>();
  for (let i = 0; i < count; i++) {
    const source = Math.min(length - 1, Math.floor((origin + (i + 0.5) * span / count) * ratio));
    const key = Math.floor(source / block);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({ source, output: i });
  }
  return Array.from(groups.values());
}

// geotiff.js reads an entire native strip even for a one-pixel window. Uncompressed,
// byte-aligned samples have addressable offsets, so use the same checked file source
// and TIFF sample readers, fetching at most a short span of each sampled scanline.
async function readRawStrips(
  image: GeoTIFFImage, rows: SamplePoint[][], columns: SamplePoint[],
  outputWidth: number, samples: number[], output: Float64Array[],
) {
  const tags = image.getFileDirectory();
  const sizes = Array.from({ length: image.getSamplesPerPixel() }, (_, i) => image.getBitsPerSample(i));
  if (image.isTiled || (tags.getValue("Compression") ?? 1) !== 1 ||
      (await tags.loadValue("Predictor") ?? 1) !== 1 || (await tags.loadValue("FillOrder") ?? 1) !== 1 ||
      ![0, 1, 2, 3].includes(tags.getValue("PhotometricInterpretation") ?? 1) ||
      sizes.some(bits => ![8, 16, 32, 64].includes(bits))) {
    throw new Error("GeoTIFF 单个瓦片或条带过大，请生成金字塔或较小的条带");
  }
  const bandOffsets: number[] = [];
  let pixelBytes = 0;
  for (const bits of sizes) {
    bandOffsets.push(pixelBytes);
    pixelBytes += bits / 8;
  }
  const planar = image.planarConfiguration === 2;
  const planes = planar ? [...new Set(samples)] : [0];
  const stripsPerPlane = Math.ceil(image.getHeight() / image.getTileHeight());
  const fileSize = image.source.fileSize!;
  const sparseValue = image.getGDALNoData() ?? 0;
  const rowCount = rows.reduce((count, row) => count + row.length, 0);
  const readers = samples.map(band => image.getReaderForSample(band));
  for (const plane of planes) {
    const stride = planar ? sizes[plane] / 8 : pixelBytes;
    const channels = samples.map((band, i) => ({ band, index: i })).filter(({ band }) => !planar || plane === band);
    const runs: SamplePoint[][] = [];
    for (const point of columns) {
      const previous = runs.at(-1);
      if (previous && (point.source - previous[0].source + 1) * stride <= 256 * 1024) previous.push(point);
      else runs.push([point]);
    }
    if (runs.length * rowCount * planes.length > 65536) throw new Error("采样位置过于分散，请降低输出尺寸或缩小视窗");
    for (const row of rows) {
      const strip = Math.floor(row[0].source / image.getTileHeight());
      const index = plane * stripsPerPlane + strip;
      const start = Number(await tags.loadValueIndexed("StripOffsets", index));
      const length = Number(await tags.loadValueIndexed("StripByteCounts", index));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0 || (start === 0 && length > 0) ||
          !Number.isSafeInteger(start + length) || start + length > fileSize) {
        throw new Error("GeoTIFF 条带范围无效");
      }
      for (const y of row) {
        const rowOffset = (y.source - strip * image.getTileHeight()) * image.getWidth() * stride;
        for (const run of runs) {
          const first = run[0].source;
          const from = rowOffset + first * stride;
          const bytes = (run.at(-1)!.source - first + 1) * stride;
          // TIFF sparse strips with no payload read as nodata, or zero when unspecified.
          let view: DataView | undefined;
          if (length || start) {
            if (!Number.isSafeInteger(from + bytes) || from + bytes > length) throw new Error("GeoTIFF 条带读取越界");
            const slice = await image.source.fetchSlice({ offset: start + from, length: bytes });
            view = new DataView(slice.data);
          }
          for (const x of run) {
            const to = y.output * outputWidth + x.output;
            for (const { band, index: channel } of channels) {
              const offset = (x.source - first) * stride + (planar ? 0 : bandOffsets[band]);
              output[channel][to] = view ? readers[channel].call(view, offset, image.littleEndian) : sparseValue;
            }
          }
        }
      }
    }
  }
}

export async function readSamples(image: GeoTIFFImage, base: GeoTIFFImage, view: ViewMetadata, samples: number[]) {
  const tileW = image.getTileWidth(), tileH = image.getTileHeight();
  const channels = image.getSamplesPerPixel();
  if (channels < 1 || channels > 1024) throw new Error("无效的波段数");
  let pixelBytes = 0;
  for (let i = 0; i < channels; i++) pixelBytes += Math.max(1, Math.ceil(image.getBitsPerSample(i) / 8));
  if (!Number.isSafeInteger(tileW * tileH * pixelBytes) || tileW < 1 || tileH < 1) {
    throw new Error("GeoTIFF 单个瓦片或条带过大，请生成金字塔或较小的条带");
  }
  const [x, y, w, h] = view.pixelWindow;
  const cols = axisGroups(x, w, view.width, tileW, image.getWidth() / base.getWidth(), image.getWidth());
  const rows = axisGroups(y, h, view.height, tileH, image.getHeight() / base.getHeight(), image.getHeight());
  if (rows.length * cols.length > 65536) throw new Error("请求涉及过多分块，请缩小范围或生成概览层");
  const data = samples.map(() => new Float64Array(view.width * view.height));
  if (tileW * tileH * pixelBytes > maxBlockBytes) {
    await readRawStrips(image, rows, cols[0], view.width, samples, data);
    return data;
  }
  for (const row of rows) {
    for (const col of cols) {
      const left = col[0].source, top = row[0].source;
      const right = col.at(-1)!.source + 1, bottom = row.at(-1)!.source + 1;
      const tile = await image.readRasters({ window: [left, top, right, bottom], samples, interleave: false });
      for (const yp of row) {
        for (const xp of col) {
          const from = (yp.source - top) * (right - left) + xp.source - left;
          const to = yp.output * view.width + xp.output;
          for (let c = 0; c < samples.length; c++) data[c][to] = tile[c][from];
        }
      }
    }
  }
  return data;
}

function stretch(values: Float64Array, alpha: Uint8Array) {
  const sample: number[] = [];
  const step = Math.max(1, Math.ceil(values.length / 65536));
  let min = Infinity, max = -Infinity, valid = 0;
  for (let i = 0; i < values.length; i++) {
    if (!alpha[i]) continue;
    const v = values[i];
    if (valid++ % step === 0) sample.push(v);
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  sample.sort((a, b) => a - b);
  const low = sample[Math.floor((sample.length - 1) * 0.02)], high = sample[Math.ceil((sample.length - 1) * 0.98)];
  const [a, b] = high > low ? [low, high] : [min, max];
  return (v: number) => b > a ? Math.round(255 * Math.max(0, Math.min(1, (v - a) / (b - a)))) : 128;
}

export function encodePreview(
  data: Float64Array[], view: ViewMetadata, nodata: number | null,
  nativeRgb: boolean, alphaSamples?: Float64Array, categorical = false,
) {
  const image = new PNG({ width: view.width, height: view.height });
  const alpha = new Uint8Array(view.width * view.height);
  for (let i = 0; i < alpha.length; i++) {
    // A scalar GDAL nodata tag represents the all-nodata RGB tuple; a zero channel alone is a valid color.
    if (data.some(band => !Number.isFinite(band[i])) || data.every(band => band[i] === nodata)) continue;
    alpha[i] = alphaSamples ? alphaSamples[i] : 255;
  }
  const channels = nativeRgb || categorical ? [] : data.map(band => stretch(band, alpha));
  for (let i = 0; i < alpha.length; i++) {
    if (!alpha[i]) continue;
    for (let c = 0; c < 3; c++) {
      const band = data.length === 1 ? 0 : c;
      let value = data[band][i];
      if (categorical) value = categoryColor(data[0][i])[c];
      else if (!nativeRgb) value = channels[band](value);
      else value = Math.min(255, Math.round(value));
      image.data[4 * i + c] = value;
    }
    image.data[4 * i + 3] = alpha[i];
  }
  return PNG.sync.write(image);
}


const palette = [
  [41, 47, 56], [45, 140, 210], [76, 176, 107], [232, 159, 61], [206, 90, 104],
  [140, 104, 190], [68, 179, 175], [225, 206, 111], [178, 127, 95], [180, 166, 195],
];
export function categoryColor(value: number) {
  return palette[((Math.trunc(value) % palette.length) + palette.length) % palette.length];
}

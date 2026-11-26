import { open, type FileHandle } from "node:fs/promises";
import { GeoTIFF, type GeoTIFFImage } from "geotiff";
import { viewExtent } from "./coordinates.js";
import { encodePreview, maxBlockBytes, readAlphaBand, readSamples } from "./samples.js";

export type Box = readonly [number, number, number, number];
export interface ViewOptions {
  mode: "overview" | "window";
  mask?: boolean;
  bbox?: Box;
  bboxCrs?: string;
  maxSize?: number;
  stretch?: "rgb_percentile" | "false_color" | "sar_db" | "categorical";
  bands?: readonly number[];
}
export interface ViewMetadata {
  width: number;
  height: number;
  pixelWindow: Box;
  bbox: Box;
  crs: string | null;
  frame: "geographic" | "projected" | "pixel";
}

export async function openTiff(file: FileHandle) {
  const { size } = await file.stat();
  const source: Parameters<typeof GeoTIFF.fromSource>[0] = {
    fileSize: size,
    async fetchSlice({ offset, length }) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || !Number.isSafeInteger(length) || length < 0 || length > maxBlockBytes) {
        throw new Error("GeoTIFF 分块范围无效或超过读取上限");
      }
      const bytes = new Uint8Array(Math.min(size - offset, length));
      let done = 0;
      while (done < bytes.length) {
        const { bytesRead } = await file.read(bytes, done, bytes.length - done, offset + done);
        if (!bytesRead) throw new Error("GeoTIFF 读取不完整");
        done += bytesRead;
      }
      return { offset, length: bytes.length, data: bytes.buffer };
    },
    async fetch(slices) {
      return Promise.all(slices.map(async (s) => (await this.fetchSlice(s)).data));
    },
    async close() { await file.close(); },
  };
  return GeoTIFF.fromSource(source);
}

export async function overviewLevel(tiff: GeoTIFF, base: GeoTIFFImage, width: number, height: number) {
  let chosen = base, previous = base;
  for (let i = 1; i < 32 && previous.getFileDirectory().nextIFDByteOffset; i++) {
    const level = await tiff.getImage(i);
    previous = level;
    const tags = level.getFileDirectory();
    if ((tags.getValue("NewSubfileType") !== 1 && tags.getValue("SubfileType") !== 2) ||
      level.getSamplesPerPixel() !== base.getSamplesPerPixel()) continue;
    if (level.getWidth() >= width && level.getHeight() >= height &&
      level.getWidth() <= chosen.getWidth() && level.getHeight() <= chosen.getHeight()) chosen = level;
  }
  return chosen;
}

/** bbox is [minX,minY,maxX,maxY] in the raster CRS, or top-left pixel space for an unreferenced raster.
 * bboxCrs="pixel" selects pixel edges explicitly. pixelWindow always reports full-resolution [x,y,w,h].
 * Bands are one-based. Display PNGs preserve encoded 8-bit RGB. Other bands use independent percentile stretches.
 */
export async function renderRasterView(path: string | FileHandle, options: ViewOptions): Promise<{ png: Buffer; metadata: ViewMetadata }> {
  const file = typeof path === "string" ? await open(path, "r") : path;
  try {
    const tiff = await openTiff(file);
    const base = await tiff.getImage();
    const orientation = await base.getFileDirectory().loadValue("Orientation");
    if (orientation && orientation !== 1) throw new Error("需要按左上角起点存储的栅格");
    const metadata = viewExtent(base, options);
    const bands = options.bands ?? (base.getSamplesPerPixel() >= 3 ? [1, 2, 3] : [1]);
    if (![1, 3].includes(bands.length) || bands.some((b) => !Number.isInteger(b) || b < 1 || b > base.getSamplesPerPixel())) {
      throw new Error("请选择影像范围内的一个或三个波段（从 1 开始）");
    }
    const level = options.mode === "overview" ? await overviewLevel(tiff, base, metadata.width, metadata.height) : base;
    const samples = bands.map(band => band - 1);
    const tags = level.getFileDirectory();
    const rgb8 = tags.getValue("PhotometricInterpretation") === 2 && samples.length === 3 &&
      samples.every(band => band < 3 && level.getBitsPerSample(band) === 8 && level.getSampleFormat(band) === 1);
    const nativeRgb = rgb8 && !options.stretch;
    const alpha = await readAlphaBand(level);
    if (alpha) samples.push(alpha.band);
    const raster = await readSamples(level, base, metadata, samples);
    const coverage = alpha ? raster.pop() : undefined;
    if (alpha && coverage) {
      const nodata = base.getGDALNoData();
      for (let i = 0; i < coverage.length; i++) {
        const fraction = Math.max(0, Math.min(1, coverage[i] / alpha.max));
        coverage[i] = Math.round(255 * fraction);
        if (alpha.associated && fraction > 0 && fraction < 1 && !raster.every(b => b[i] === nodata)) {
          for (let b = 0; b < raster.length; b++) if (samples[b] < alpha.colorBands) raster[b][i] /= fraction;
        }
      }
    }
    if (options.stretch === "sar_db") {
      const nodata = base.getGDALNoData();
      for (const band of raster) for (let i = 0; i < band.length; i++) {
        const value = band[i]; band[i] = value > 0 && value !== nodata ? 10 * Math.log10(value) : NaN;
      }
    }
    if (options.mask) {
      const nodata = base.getGDALNoData();
      for (const band of raster) for (let i = 0; i < band.length; i++) {
        const v = band[i]; band[i] = Number.isFinite(v) && v !== nodata && v !== 0 ? 255 : NaN;
      }
    }
    const png = encodePreview(raster, metadata, options.stretch === "sar_db" || options.mask ? null : base.getGDALNoData(), nativeRgb || !!options.mask, coverage, options.stretch === "categorical");
    return { png, metadata };
  } finally { if (typeof path === "string") await file.close(); }
}

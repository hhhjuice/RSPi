import { open } from "node:fs/promises";
import { writeArrayBuffer, type GeoTIFFImage, type GeotiffWriterMetadata } from "geotiff";
import type { GeoAsset } from "@rspi/protocol";
import { openTiff, overviewLevel, type ViewOptions, type ViewMetadata } from "./view/index.js";
import { reprojectBox, viewExtent } from "./view/coordinates.js";
import { readAlphaBand, readSamples } from "./view/samples.js";

// Probe the offset table at each end and its middle. Classifying the map read strategy
// does not require reading all tile entries or decoding any full-resolution tiles.
async function tileRange(image: GeoTIFFImage) {
  if (!image.isTiled) return;
  const count =
    Math.ceil(image.getWidth() / image.getTileWidth()) *
    Math.ceil(image.getHeight() / image.getTileHeight()) *
    (image.planarConfiguration === 2 ? image.getSamplesPerPixel() : 1);
  if (!Number.isSafeInteger(count) || count < 1) return;
  const tags = image.getFileDirectory();
  let first = 0,
    end = 0;
  for (const index of new Set([0, Math.floor(count / 2), count - 1])) {
    const offset = Number(await tags.loadValueIndexed("TileOffsets", index));
    const size = Number(await tags.loadValueIndexed("TileByteCounts", index));
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(offset + size) ||
      !size ||
      offset < end ||
      offset <= 0 ||
      offset + size > image.source.fileSize!
    )
      return;
    if (index === 0) first = offset;
    end = offset + size;
  }
  return { first, end };
}

export async function inspectRaster(path: string) {
  const file = await open(path, "r");
  try {
    const tiff = await openTiff(file);
    const image = await tiff.getImage();
    const n = image.getSamplesPerPixel();
    if (n < 1 || n > 1024) throw Error("无效波段数");
    const sample = viewExtent(image, { mode: "overview", maxSize: 64 });
    const [, , width, height] = sample.pixelWindow;
    const overviewLevels: number[][] = [];
    let level = image;
    let previousTiles = await tileRange(image);
    let orderedPyramid = !!previousTiles && tiff.firstIFDOffset < 16384;
    let lastDirectory = tiff.firstIFDOffset;
    for (let i = 1; i < 32 && level.getFileDirectory().nextIFDByteOffset; i++) {
      const previous = level;
      const nextDirectory = previous.getFileDirectory().nextIFDByteOffset;
      orderedPyramid &&= lastDirectory < nextDirectory;
      lastDirectory = nextDirectory;
      level = await tiff.getImage(i);
      const tags = level.getFileDirectory();
      if (tags.getValue("NewSubfileType") === 1 || tags.getValue("SubfileType") === 2) {
        overviewLevels.push([level.getWidth(), level.getHeight()]);
        const range = await tileRange(level);
        orderedPyramid &&=
          !!range &&
          !!previousTiles &&
          range.end <= previousTiles.first &&
          range.first > lastDirectory &&
          level.getWidth() <= previous.getWidth() &&
          level.getHeight() <= previous.getHeight();
        previousTiles = range;
      } else orderedPyramid = false;
    }
    let bboxWgs84: [number, number, number, number] | undefined;
    if (sample.crs)
      try {
        bboxWgs84 = [...reprojectBox(sample.bbox, sample.crs, "EPSG:4326")];
      } catch {
        /* Native coordinates remain usable offline. */
      }
    const layout = await tiff.getGhostValues();
    // Recognize GDAL's declaration or an ordered, tiled internal pyramid with IFDs before imagery.
    const isCog =
      image.isTiled &&
      layout?.KNOWN_INCOMPATIBLE_EDITION !== "YES" &&
      (layout?.LAYOUT === "IFDS_BEFORE_DATA" ||
        (orderedPyramid && overviewLevels.length > 0 && !level.getFileDirectory().nextIFDByteOffset));
    const bytesPerPixel = Array.from({ length: n }, (_, i) =>
      Math.ceil(image.getBitsPerSample(i) / 8),
    ).reduce((a, b) => a + b, 0);
    const spatial: GeoAsset["spatial"] = {
      frame: sample.frame,
      crs: sample.crs,
      width,
      height,
      bbox: [...sample.bbox],
      bboxWgs84,
      pixelSize: [(sample.bbox[2] - sample.bbox[0]) / width, (sample.bbox[3] - sample.bbox[1]) / height],
      fileSize: (await file.stat()).size,
      blockBytes: image.getTileWidth() * image.getTileHeight() * bytesPerPixel,
      isCog,
      overviewLevels,
    };
    const nodata = image.getGDALNoData();
    const prefix = ["", "uint", "int", "float"][image.getSampleFormat(0)] ?? "bits";
    const spectral: GeoAsset["spectral"] = {
      bandCount: n,
      dtype: prefix + image.getBitsPerSample(0),
      hasAlpha: Boolean(await readAlphaBand(image)),
      nodata,
    };
    const sampled = await overviewLevel(tiff, image, sample.width, sample.height);
    const channels = await readSamples(sampled, image, sample, n >= 3 ? [0, 1, 2] : [0]);
    const first = channels[0];
    if (image.getBitsPerSample(0) !== 8)
      spectral.displayRanges = channels.map((b) => {
        const stats = statistics(b, nodata);
        return stats.quantiles && stats.quantiles[0] < stats.quantiles[2]
          ? [stats.quantiles[0], stats.quantiles[2]]
          : null;
      });
    spectral.validRatio =
      first.reduce((n, v) => n + Number(Number.isFinite(v) && v !== nodata), 0) / first.length;
    return { spatial, spectral };
  } finally {
    await file.close();
  }
}

export async function samplesFor(
  path: string,
  options: ViewOptions,
  bands: number[] | undefined,
  maxPixels?: number,
) {
  const file = await open(path, "r");
  try {
    const tiff = await openTiff(file);
    const image = await tiff.getImage();
    const metadata = viewExtent(image, options);
    if (maxPixels && !options.maxSize) {
      metadata.width = metadata.pixelWindow[2];
      metadata.height = metadata.pixelWindow[3];
    }
    if (maxPixels && metadata.width * metadata.height > maxPixels)
      throw Error("运算超过像元上限，请缩小窗口、指定 maxSize 或使用远程 MCP");
    const indices = bands ?? Array.from({ length: image.getSamplesPerPixel() }, (_, i) => i + 1);
    if (
      !indices.length ||
      indices.length > 32 ||
      indices.some((i) => !Number.isInteger(i) || i < 1 || i > image.getSamplesPerPixel())
    )
      throw Error("请选择有效波段（从 1 开始，每次最多 32 个）");
    // Statistical previews can use reduced IFDs; indices use the original pixel values.
    const level =
      maxPixels || options.mode === "window"
        ? image
        : await overviewLevel(tiff, image, metadata.width, metadata.height);
    const data = await readSamples(
      level,
      image,
      metadata,
      indices.map((i) => i - 1),
    );
    return { metadata, data, bands: indices, nodata: image.getGDALNoData() };
  } finally {
    await file.close();
  }
}

export function statistics(values: ArrayLike<number>, nodata: number | null) {
  let min = Infinity,
    max = -Infinity,
    sum = 0,
    count = 0;
  const quantiles: number[] = [];
  const step = Math.max(1, Math.ceil(values.length / 65536));
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || v === nodata) continue;
    if (count++ % step === 0) quantiles.push(v);
    min = Math.min(v, min);
    max = Math.max(v, max);
    sum += v;
  }
  if (!count) return { count };
  quantiles.sort((a, b) => a - b);
  const histogram = Array<number>(16).fill(0);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v) && v !== nodata)
      histogram[max === min ? 0 : Math.min(15, Math.floor((16 * (v - min)) / (max - min)))]++;
  }
  return {
    count,
    min,
    max,
    mean: sum / count,
    quantiles: [0.02, 0.5, 0.98].map((p) => quantiles[Math.round((quantiles.length - 1) * p)]),
    histogram,
  };
}

export const indexNames = ["NDVI", "NDWI", "MNDWI", "NDBI", "EVI", "SAVI"] as const;
export type IndexName = (typeof indexNames)[number];
export function calculateIndex(name: IndexName, data: Float64Array[], nodata: number | null, scale: number) {
  if (!(scale > 0) || !Number.isFinite(scale)) throw Error("反射率比例必须大于零");
  if (data.length !== (name === "EVI" ? 3 : 2))
    throw Error("请按指数定义提供对应波段，EVI 需要 NIR、Red、Blue");
  const out = new Float32Array(data[0].length);
  for (let i = 0; i < out.length; i++) {
    if (data.some((band) => !Number.isFinite(band[i]) || band[i] === nodata)) {
      out[i] = NaN;
      continue;
    }
    const a = data[0][i] * scale,
      b = data[1][i] * scale;
    const denominator =
      name === "EVI" ? a + 6 * b - 7.5 * data[2][i] * scale + 1 : a + b + (name === "SAVI" ? 0.5 : 0);
    const gain = name === "EVI" ? 2.5 : name === "SAVI" ? 1.5 : 1;
    out[i] = denominator === 0 ? NaN : (gain * (a - b)) / denominator;
  }
  return out;
}

export function writeIndex(data: Float32Array, view: ViewMetadata) {
  const { width, height, crs, bbox, frame } = view;
  const meta: GeotiffWriterMetadata = {
    width,
    height,
    GDAL_NODATA: "nan",
    SampleFormat: [3],
    BitsPerSample: [32],
    ModelTiepoint: [0, 0, 0, bbox[0], bbox[3], 0],
    ModelPixelScale: [(bbox[2] - bbox[0]) / width, (bbox[3] - bbox[1]) / height, 0],
    GTRasterTypeGeoKey: 1,
  };
  if (frame === "projected") {
    meta.ProjectedCSTypeGeoKey = Number(crs!.slice(5));
    meta.GTModelTypeGeoKey = 1;
  } else {
    meta.GeographicTypeGeoKey = crs ? Number(crs.slice(5)) : 32767;
    meta.GTModelTypeGeoKey = crs ? 2 : 32767;
  }
  return new Uint8Array(writeArrayBuffer(data, meta));
}

import { open, stat, type FileHandle } from "node:fs/promises";
import { GeoTIFF, type GeoTIFFImage } from "geotiff";
import { bboxTransform, normalizeEpsg, resolveCrs } from "../crs/index.js";
import { encodePngFast, encodePreviewRgba, maxBlockBytes, readAlphaBand, readSamples } from "./samples.js";

export type Box = readonly [number, number, number, number];
export interface ViewOptions { mode: "overview" | "window"; mask?: boolean; bbox?: Box; bboxCrs?: string; maxSize?: number; stretch?: "rgb_percentile" | "false_color" | "sar_db" | "categorical"; bands?: readonly number[] }
export interface ViewMetadata { width: number; height: number; pixelWindow: Box; bbox: Box; crs: string | null; frame: "geographic" | "projected" | "pixel" }

function readTransform(image: GeoTIFFImage) {
  const keys = image.getGeoKeys(), model = keys?.GTModelTypeGeoKey;
  if (model !== undefined && model !== 1 && model !== 2) return;
  const projected = keys?.ProjectedCSTypeGeoKey, code = projected ?? keys?.GeographicTypeGeoKey;
  if (!Number.isInteger(code) || code <= 0 || code >= 32767 || (model === 1 && !projected)) return;
  const tags = image.getFileDirectory(), m = tags.getValue("ModelTransformation"), s = tags.getValue("ModelPixelScale"), t = tags.getValue("ModelTiepoint");
  let x: number, y: number, dx: number, dy: number;
  if (m) { if (m[1] || m[4] || m[12] || m[13] || m[15] !== 1) throw new Error("旋转或倾斜影像需要先校正为北向上栅格"); [dx, dy, x, y] = [m[0], m[5], m[3], m[7]]; }
  else if (s && t && t.length === 6) { [dx, dy] = [s[0], -s[1]]; [x, y] = [t[3] - t[0] * dx, t[4] - t[1] * dy]; } else return;
  if (![x, y, dx, dy].every(Number.isFinite) || dx <= 0 || dy >= 0) throw new Error("需要有效的北向上像元变换");
  if (keys?.GTRasterTypeGeoKey === 2) { x -= dx / 2; y -= dy / 2; }
  return { x, y, dx, dy, crs: `EPSG:${code}`, frame: projected ? ("projected" as const) : ("geographic" as const) };
}

export function reprojectBox(box: Box, source: string, target: string): Box {
  const s = normalizeEpsg(source), t = normalizeEpsg(target); if (s === t) return box;
  const tr = bboxTransform(source, target);
  const srcMeta = resolveCrs(s), dstMeta = resolveCrs(t), clampLat = srcMeta.geographic && t === "EPSG:3857";
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const push = (px: number, py: number) => {
    const [tx, ty] = tr([px, clampLat ? Math.max(-85.051129, Math.min(85.051129, py)) : py]);
    if (tx < minX) minX = tx; if (tx > maxX) maxX = tx; if (ty < minY) minY = ty; if (ty > maxY) maxY = ty;
  };
  for (let i = 0; i <= 16; i++) { const x = box[0] + ((box[2] - box[0]) * i) / 16, y = box[1] + ((box[3] - box[1]) * i) / 16; push(x, box[1]); push(x, box[3]); push(box[0], y); push(box[2], y); }
  for (let j = 1; j <= 3; j++) for (let i = 1; i <= 3; i++) push(box[0] + ((box[2] - box[0]) * i) / 4, box[1] + ((box[3] - box[1]) * j) / 4);
  if (box[0] <= 0 && box[2] >= 0 && box[1] <= 0 && box[3] >= 0) {
    push(0, 0);
    if (!srcMeta.geographic && dstMeta.geographic && (maxY >= 89.9999 || minY <= -89.9999)) { minX = -180; maxX = 180; }
  }
  return [minX, minY, maxX, maxY];
}

export function viewExtent(image: GeoTIFFImage, options: ViewOptions): ViewMetadata {
  const maxSize = options.maxSize ?? 1024;
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 2048) throw new Error("size 必须是 1 到 2048 之间的整数");
  const geo = readTransform(image);
  let bounds: Box = [0, 0, image.getWidth(), image.getHeight()];
  if (options.mode === "window") {
    const b = options.bbox;
    if (!b || b.length !== 4 || !b.every(Number.isFinite) || b[2] <= b[0] || b[3] <= b[1]) throw new Error("bbox 无效");
    if (options.bboxCrs === "pixel" || (!geo && !options.bboxCrs)) bounds = b;
    else { if (!geo) throw new Error("像素影像缺少 CRS，无法转换地理范围"); const [w, s, e, n] = reprojectBox(b, options.bboxCrs ?? geo.crs, geo.crs); bounds = [(w - geo.x) / geo.dx, (n - geo.y) / geo.dy, (e - geo.x) / geo.dx, (s - geo.y) / geo.dy]; }
  }
  const l = Math.max(0, Math.floor(bounds[0])), t = Math.max(0, Math.floor(bounds[1])), r = Math.min(image.getWidth(), Math.ceil(bounds[2])), bt = Math.min(image.getHeight(), Math.ceil(bounds[3])), w = r - l, h = bt - t;
  if (w <= 0 || h <= 0) throw new Error("bbox 与影像没有交集");
  const sc = Math.min(1, maxSize / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * sc)), height: Math.max(1, Math.round(h * sc)), pixelWindow: [l, t, w, h], bbox: geo ? [geo.x + l * geo.dx, geo.y + bt * geo.dy, geo.x + r * geo.dx, geo.y + t * geo.dy] : [l, t, r, bt], crs: geo?.crs ?? null, frame: geo?.frame ?? "pixel" };
}

const TIFF_CACHE_MAX = 8;
interface CacheEntry { stamp: string; size: number; file: FileHandle; tiff: GeoTIFF; base: GeoTIFFImage; refs: number; timer?: NodeJS.Timeout; dead?: boolean; closed?: boolean }
interface InFlight { promise: Promise<CacheEntry>; waiters: number }
const tiffCache = new Map<string, CacheEntry>(), inFlightOpen = new Map<string, InFlight>();
const stampOf = (st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const closeEntry = (e: CacheEntry): Promise<void> => { if (e.closed) return Promise.resolve(); e.closed = true; clearTimeout(e.timer); return e.file.close().catch(() => {}); };
const retireEntry = (path: string, e: CacheEntry) => { if (tiffCache.get(path) === e) tiffCache.delete(path); clearTimeout(e.timer); e.dead = true; if (e.refs === 0) void closeEntry(e); };
const evictIdle = (limit: number) => {
  const closing: Promise<void>[] = [];
  for (const [k, v] of tiffCache) {
    if (tiffCache.size <= limit) break;
    if (v.refs === 0) { tiffCache.delete(k); v.dead = true; closing.push(closeEntry(v)); }
  }
  return closing;
};

function openSource(file: FileHandle, size: number) {
  return GeoTIFF.fromSource({
    fileSize: size,
    async fetchSlice({ offset, length }) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || !Number.isSafeInteger(length) || length < 0 || length > maxBlockBytes) throw new Error("GeoTIFF 分块范围无效或超过读取上限");
      const bytes = new Uint8Array(Math.min(size - offset, length));
      for (let done = 0; done < bytes.length; ) { const { bytesRead } = await file.read(bytes, done, bytes.length - done, offset + done); if (!bytesRead) throw new Error("GeoTIFF 读取不完整"); done += bytesRead; }
      return { offset, length: bytes.length, data: bytes.buffer };
    },
    async fetch(slices) { return Promise.all(slices.map(async (s) => (await this.fetchSlice(s)).data)); },
    async close() { await file.close(); },
  });
}

async function openCached(path: string): Promise<CacheEntry> {
  const existing = inFlightOpen.get(path);
  if (existing) { existing.waiters++; return existing.promise; }
  const flight: InFlight = { waiters: 1, promise: undefined as unknown as Promise<CacheEntry> };
  flight.promise = (async () => {
    let file: FileHandle | undefined;
    try {
      file = await open(path, "r");
      const st = await file.stat({ bigint: true }), size = Number(st.size), tiff = await openSource(file, size), base = await tiff.getImage();
      const e: CacheEntry = { stamp: stampOf(st), size, file, tiff, base, refs: flight.waiters };
      if (inFlightOpen.get(path) === flight) inFlightOpen.delete(path);
      const prev = tiffCache.get(path); if (prev) retireEntry(path, prev);
      evictIdle(TIFF_CACHE_MAX - 1);
      tiffCache.set(path, e);
      return e;
    } catch (err) {
      if (inFlightOpen.get(path) === flight) inFlightOpen.delete(path);
      if (file) await file.close().catch(() => {});
      throw err;
    }
  })();
  inFlightOpen.set(path, flight);
  return flight.promise;
}

export async function withTiff<T>(path: string | FileHandle, fn: (tiff: GeoTIFF, base: GeoTIFFImage, size: number) => Promise<T>): Promise<T> {
  if (typeof path !== "string") { const size = (await path.stat()).size, tiff = await openSource(path, size); return fn(tiff, await tiff.getImage(), size); }
  let e: CacheEntry | undefined;
  const cached = tiffCache.get(path);
  if (cached) {
    let st;
    try { st = await stat(path, { bigint: true }); }
    catch (err) { retireEntry(path, cached); throw err; }
    const cur = tiffCache.get(path);
    if (cur && !cur.dead && cur.stamp === stampOf(st)) { clearTimeout(cur.timer); tiffCache.delete(path); tiffCache.set(path, cur); cur.refs++; e = cur; }
    else if (cur === cached) retireEntry(path, cur);
  }
  e ??= await openCached(path);
  try { return await fn(e.tiff, e.base, e.size); }
  finally {
    if (--e.refs === 0) {
      if (e.dead || tiffCache.get(path) !== e) await closeEntry(e);
      else {
        const closing = tiffCache.size > TIFF_CACHE_MAX ? evictIdle(TIFF_CACHE_MAX) : [];
        if (closing.length) await Promise.all(closing);
        if (!e.refs && !e.dead && tiffCache.get(path) === e) {
          clearTimeout(e.timer);
          e.timer = setTimeout(() => { if (!e.refs && tiffCache.get(path) === e) { tiffCache.delete(path); e.dead = true; void closeEntry(e); } }, 2000).unref();
        }
      }
    }
  }
}

export async function overviewLevel(tiff: GeoTIFF, base: GeoTIFFImage, width: number, height: number) {
  let chosen = base, prev = base;
  for (let i = 1; i < 32 && prev.getFileDirectory().nextIFDByteOffset; i++) {
    const lvl = await tiff.getImage(i), tags = (prev = lvl).getFileDirectory();
    if ((tags.getValue("NewSubfileType") !== 1 && tags.getValue("SubfileType") !== 2) || lvl.getSamplesPerPixel() !== base.getSamplesPerPixel()) continue;
    if (lvl.getWidth() >= width && lvl.getHeight() >= height && lvl.getWidth() <= chosen.getWidth() && lvl.getHeight() <= chosen.getHeight()) chosen = lvl;
  }
  return chosen;
}

export async function renderRasterRgba(path: string | FileHandle, options: ViewOptions): Promise<{ rgba: Buffer; metadata: ViewMetadata }> {
  return withTiff(path, async (tiff, base) => {
    if ((await base.getFileDirectory().loadValue("Orientation") ?? 1) !== 1) throw new Error("需要按左上角起点存储的栅格");
    const metadata = viewExtent(base, options), spp = base.getSamplesPerPixel(), bands = options.bands ?? (spp >= 3 ? [1, 2, 3] : [1]);
    if (![1, 3].includes(bands.length) || bands.some((b) => !Number.isInteger(b) || b < 1 || b > spp)) throw new Error("请选择影像范围内的一个或三个波段（从 1 开始）");
    const level = options.mode === "overview" ? await overviewLevel(tiff, base, metadata.width, metadata.height) : base;
    const samples = bands.map((b) => b - 1), nativeRgb = !options.stretch && level.getFileDirectory().getValue("PhotometricInterpretation") === 2 && samples.length === 3 && samples.every((b) => b < 3 && level.getBitsPerSample(b) === 8 && level.getSampleFormat(b) === 1);
    const alpha = await readAlphaBand(level); if (alpha) samples.push(alpha.band);
    const raster = await readSamples(level, base, metadata, samples, options.stretch === "sar_db" || !!options.mask || !!alpha?.associated), cov = alpha ? raster.pop() : undefined, nodata = base.getGDALNoData();
    if (alpha && cov) for (let i = 0; i < cov.length; i++) { const f = Math.max(0, Math.min(1, cov[i] / alpha.max)); cov[i] = Math.round(255 * f); if (alpha.associated && f > 0 && f < 1 && !raster.every((b) => b[i] === nodata)) for (let b = 0; b < raster.length; b++) if (samples[b] < alpha.colorBands) raster[b][i] /= f; }
    if (options.stretch === "sar_db" || options.mask) for (const band of raster) for (let i = 0; i < band.length; i++) { const v = band[i]; band[i] = options.mask ? (Number.isFinite(v) && v !== nodata && v !== 0 ? 255 : NaN) : (v > 0 && v !== nodata ? 10 * Math.log10(v) : NaN); }
    return { rgba: encodePreviewRgba(raster, metadata, options.stretch === "sar_db" || options.mask ? null : nodata, nativeRgb || !!options.mask, cov, options.stretch === "categorical"), metadata };
  });
}

export async function renderRasterView(path: string | FileHandle, options: ViewOptions): Promise<{ png: Buffer; metadata: ViewMetadata }> {
  const { rgba, metadata } = await renderRasterRgba(path, options);
  return { png: encodePngFast(rgba, metadata.width, metadata.height), metadata };
}

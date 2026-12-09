import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAsset, getTaskDir, loadConfig, resolveAssetFile, upsertAsset } from "@rspi/core";
import { activeTaskId, ensureTask } from "@rspi/core/tasks";
import { writeProjectFile } from "@rspi/core/paths";
import type { GeoAsset } from "@rspi/protocol";
import { coordEach } from "@turf/turf";
import type { MultiPolygon, Polygon } from "geojson";
import { Type } from "typebox";
import { bboxTransform } from "./crs/index.js";
import { calculateIndex, indexNames, inspectRaster, samplesFor, statistics, writeIndex } from "./raster.js";
import { measureVector, readVector, relateVector, transformVector, vectorSpace } from "./vector.js";
import { renderRasterRgba, reprojectBox, type Box, type ViewOptions } from "./view/index.js";
import { drawGrid, drawMask, drawVector, rasterizePolygons } from "./view/overlay.js";
import { categoryColor, encodePngFast } from "./view/samples.js";

const Opt = Type.Optional, StrEnum = <const T extends readonly string[]>(v: T) => Type.Unsafe<T[number]>({ type: "string", enum: [...v] });
const Asset = Type.String({ minLength: 1, description: "已登记 assetId 或本地路径" }), Numbers = Type.Array(Type.Number(), { minItems: 4, maxItems: 4 });
const Region = { window: Opt(Numbers), bbox: Opt(Numbers), bboxCrs: Opt(Type.String()), maxSize: Opt(Type.Integer({ minimum: 1, maximum: 2048 })) };
const Bands = Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 32 }), Frame = StrEnum(["geographic", "projected", "pixel"]);
const spaceArgs = { frame: Opt(Frame), crs: Opt(Type.String()) }, point = Type.Array(Type.Number(), { minItems: 2, maxItems: 2, description: "坐标 [x, y]" });
const answer = <T>(details: T) => ({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details }), R2 = 6371008.8 ** 2, DEG = Math.PI / 180;

function options(args: { window?: number[]; bbox?: number[]; bboxCrs?: string; maxSize?: number }): ViewOptions {
  if (args.window && args.bbox) throw Error("请选择 window 或 bbox");
  if (args.window) { if (args.window.length !== 4 || !args.window.every(Number.isInteger) || args.window[2] < 1 || args.window[3] < 1) throw Error("window 应为整数 x、y、宽、高"); const [x, y, w, h] = args.window; return { mode: "window", bbox: [x, y, x + w, y + h], bboxCrs: "pixel", maxSize: args.maxSize }; }
  if (args.bbox && args.bbox.length !== 4) throw Error("bbox 应包含 4 个数值 [minX, minY, maxX, maxY]");
  return { mode: args.bbox ? "window" : "overview", bbox: args.bbox as Box | undefined, bboxCrs: args.bboxCrs, maxSize: args.maxSize };
}
function resolveInput(ctx: ExtensionContext, ref: string, quantitative = false) {
  const config = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() }).config, roots = config.web.dataRoots, asset = getAsset(ctx.cwd, ref);
  if (quantitative && asset?.dataRole === "display_only") throw Error("display_only 资产仅供展示，定量计算需要原始资产");
  return { asset, path: resolveAssetFile(ctx.cwd, asset?.localPath ?? ref, roots), roots, config };
}
const record = (pi: ExtensionAPI, ctx: ExtensionContext, asset: Omit<GeoAsset, "assetId"> & { assetId?: string }, roots?: string[]) => { const res = upsertAsset(ctx.cwd, asset, roots); pi.appendEntry("rspi-asset", res); return res; };
async function inspect(pi: ExtensionAPI, ctx: ExtensionContext, ref: string) {
  const { asset, path, roots } = resolveInput(ctx, ref), info = await inspectRaster(path);
  return record(pi, ctx, { ...asset, localPath: path, kind: "raster", dataRole: asset?.dataRole, taskId: asset?.taskId ?? activeTaskId(ctx), spatial: { ...asset?.spatial, ...info.spatial }, spectral: { ...asset?.spectral, ...info.spectral } }, roots);
}
function product(pi: ExtensionAPI, ctx: ExtensionContext, goal: string, subdir: string, ext: string, data: Uint8Array | string) {
  const task = ensureTask(pi, ctx, goal), id = randomUUID(); let dir = getTaskDir(ctx.cwd, task.taskId);
  if (process.env.RSPI_SUBAGENT === "1") {
    const step = process.env.RSPI_STEP_ID; if (!step || !/^[a-zA-Z0-9_-]+$/.test(step)) throw Error("子会话缺少有效步骤 ID");
    dir = join(dir, "steps", step); if (!process.env.RSPI_STEP_DIR || realpathSync(resolve(ctx.cwd, process.env.RSPI_STEP_DIR)) !== realpathSync(dir)) throw Error("步骤目录与任务不匹配");
  }
  const path = relative(ctx.cwd, join(dir, subdir, `${id}.${ext}`)); writeProjectFile(ctx.cwd, path, data); return { id, path, taskId: task.taskId };
}
async function visionDescription(ctx: ExtensionContext, ref: string, png: Buffer, signal?: AbortSignal) {
  const s = ref.indexOf("/"), model = s > 0 ? ctx.modelRegistry.find(ref.slice(0, s), ref.slice(s + 1)) : ctx.modelRegistry.getAvailable().find((c) => c.id === ref);
  if (!model?.input.includes("image")) return "所配置的视觉模型不可用：" + ref;
  try { const r = await ctx.modelRegistry.streamSimple(model, { messages: [{ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "请简要描述此遥感显示图中的可见特征。定量判断以原始栅格为准。" }, { type: "image", mimeType: "image/png", data: png.toString("base64") }] }] }, { signal, maxTokens: 512 }).result(); return r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") || "视觉模型未返回描述"; }
  catch { signal?.throwIfAborted(); return "视觉模型请求未完成，可使用已登记的视图"; }
}
const loadVec = async (ctx: ExtensionContext, ref: string, args: { frame?: "geographic" | "pixel" | "projected"; crs?: string }) => { const input = resolveInput(ctx, ref, true); return { data: await readVector(input.path), space: vectorSpace(input.asset, args.frame, args.crs), path: input.path }; };

export default function geo(pi: ExtensionAPI) {
  pi.registerTool({ name: "geo_inspect", label: "勘查栅格", description: "读取 GeoTIFF 空间、波段、概览与首波段抽样有效率，并登记本地资产。", parameters: Type.Object({ asset: Asset }), execute: async (_id, args, _s, _u, ctx) => answer(await inspect(pi, ctx, args.asset)) });
  pi.registerTool({
    name: "geo_view", label: "查看影像", description: "生成定位 PNG。window 是原图像素 [x,y,w,h]；bbox 为范围边界；波段从 1 开始。",
    parameters: Type.Object({ asset: Asset, mode: StrEnum(["overview", "window", "bbox"]), ...Region, bands: Opt(Bands), stretch: Opt(StrEnum(["rgb_percentile", "false_color", "sar_db", "categorical"])), grid: Opt(Type.Boolean()), overlays: Opt(Type.Array(Type.Object({ asset: Asset, style: Opt(Type.Object({ color: Opt(Type.String({ pattern: "^#[a-fA-F0-9]{6}$" })), opacity: Opt(Type.Number({ minimum: 0, maximum: 1 })), fill: Opt(Type.Boolean()) })) }), { maxItems: 8 })) }),
    async execute(toolCallId, args, signal, _u, ctx) {
      const input = resolveInput(ctx, args.asset), parent = input.asset?.spectral && input.asset.spatial?.bbox ? input.asset : await inspect(pi, ctx, args.asset);
      if ((args.mode === "window" && !args.window) || (args.mode === "bbox" && !args.bbox) || (args.mode === "overview" && (args.window || args.bbox))) throw Error("mode 与窗口范围不匹配");
      if (args.stretch === "false_color" && args.bands?.length !== 3) throw Error("假彩色需要指定三个波段");
      if (args.stretch === "categorical" && (args.bands?.length ?? 1) !== 1) throw Error("分类渲染使用一个波段");
      const opt = { ...options(args), bands: args.bands ?? (args.stretch === "categorical" ? [1] : undefined), stretch: args.stretch };
      const { rgba, metadata: meta } = await renderRasterRgba(input.path, opt), canvas = { width: meta.width, height: meta.height, data: rgba };
      for (const ov of args.overlays ?? []) {
        const src = resolveInput(ctx, ov.asset);
        if (src.asset?.kind === "vector" || /\.(geojson|json)$/i.test(src.path)) drawVector(canvas, await readVector(src.path), meta, src.asset?.spatial ? src.asset.spatial.crs : meta.crs ? "EPSG:4326" : null, ov.style ?? {});
        else { const m = await renderRasterRgba(src.path, { mode: "window", bbox: meta.bbox, bboxCrs: meta.crs ?? "pixel", bands: [1], maxSize: opt.maxSize, mask: true }); drawMask(canvas, { width: m.metadata.width, height: m.metadata.height, data: m.rgba }, meta, m.metadata, ov.style ?? {}); }
      }
      if (args.grid ?? (args.mode === "overview" && meta.width >= 96 && meta.height >= 64)) drawGrid(canvas, meta);
      const png = encodePngFast(rgba, meta.width, meta.height), file = product(pi, ctx, "查看遥感影像", "views", "png", png);
      const [x, y, w, h] = meta.pixelWindow, assetId = "v-" + file.id, mapping = file.path.replace(/\.png$/, ".json");
      const details = { ...meta, viewId: assetId, assetId, parentAssetId: parent.assetId, path: file.path, ...(args.stretch === "categorical" ? { legend: Array.from({ length: 10 }, (_, i) => ({ classModulo10: i, rgb: categoryColor(i) })) } : {}) };
      writeProjectFile(ctx.cwd, mapping, JSON.stringify(details));
      record(pi, ctx, { assetId, localPath: file.path, taskId: file.taskId, kind: "image", dataRole: "display_only", companions: [mapping], spatial: { frame: meta.frame, crs: meta.crs, width: meta.width, height: meta.height, bbox: [...meta.bbox], parentTransform: { parentId: parent.assetId, affine: [x, w / meta.width, 0, y, 0, h / meta.height] } }, producedBy: { tool: "geo_view", toolCallId, args } });
      const text = { type: "text" as const, text: JSON.stringify(details) };
      if (ctx.model?.input.includes("image")) return { details, content: [text, { type: "image" as const, mimeType: "image/png", data: png.toString("base64") }] };
      if (input.config.roles.vision) { const description = await visionDescription(ctx, input.config.roles.vision, png, signal); return { details: { ...details, description }, content: [text, { type: "text" as const, text: description }] }; }
      return { details, content: [text] };
    },
  });
  pi.registerTool({
    name: "geo_band_stats", label: "波段统计", description: "按窗口或矢量 AOI 抽样，计算有效像元的最小值、最大值、均值、分位数和直方图。",
    parameters: Type.Object({ asset: Asset, bands: Opt(Bands), aoi: Opt(Asset), ...Region }),
    async execute(_id, args, _s, _u, ctx) {
      const input = resolveInput(ctx, args.asset, true), source = args.aoi ? resolveInput(ctx, args.aoi, true) : undefined;
      const r = await samplesFor(input.path, { ...options(args), maxSize: Math.min(args.maxSize ?? 256, 512) }, args.bands, undefined, !!source);
      if (source) {
        const aoi = await readVector(source.path), space = source.asset?.spatial ?? { frame: "geographic" as const, crs: "EPSG:4326" };
        if ((!space.crs && space.frame !== "pixel") || (!!space.crs !== !!r.metadata.crs && space.frame !== "pixel")) throw Error("AOI 坐标框架与栅格不兼容");
        const geom = space.crs && space.crs !== r.metadata.crs ? transformVector(aoi, space.crs, r.metadata.crs!) : aoi;
        const polys = geom.features.map((f) => f.geometry).filter((g): g is Polygon | MultiPolygon => g?.type === "Polygon" || g?.type === "MultiPolygon");
        if (!polys.length) throw Error("AOI 需要多边形");
        const { width, height } = r.metadata, mask = new Uint8Array(width * height);
        rasterizePolygons(polys, r.metadata, space.frame === "pixel", (row, c0, c1) => mask.fill(1, row * width + c0, row * width + c1));
        for (const band of r.data) for (let i = 0; i < mask.length; i++) if (!mask[i]) band[i] = NaN;
      }
      return answer({ sample: r.metadata, bands: r.data.map((v, i) => ({ band: r.bands[i], ...statistics(v, r.nodata) })) });
    },
  });
  pi.registerTool({
    name: "geo_index", label: "计算遥感指数", description: "小窗口指数。波段顺序 NDVI/SAVI NIR,Red；NDWI Green,NIR；MNDWI Green,SWIR；NDBI SWIR,NIR；EVI NIR,Red,Blue。scale 用于把 DN 转为反射率。",
    parameters: Type.Object({ asset: Asset, index: StrEnum(indexNames), bands: Bands, scale: Opt(Type.Number({ exclusiveMinimum: 0 })), threshold: Opt(Type.Number()), ...Region }),
    async execute(toolCallId, args, _s, _u, ctx) {
      const input = resolveInput(ctx, args.asset, true); if (args.bands.length !== (args.index === "EVI" ? 3 : 2)) throw Error("波段数与指数不匹配");
      const r = await samplesFor(input.path, options(args), args.bands, Math.min(16_000_000, input.config.limits.geoIndexMaxPixels));
      const index = calculateIndex(args.index, r.data, r.nodata, args.scale ?? 1), { bbox, crs, width, height, frame } = r.metadata, dx = (bbox[2] - bbox[0]) / width, dy = (bbox[3] - bbox[1]) / height, cutoff = args.threshold;
      let areaAbove = 0, countAbove = 0; const toWgs84 = cutoff !== undefined && frame === "geographic" && crs !== "EPSG:4326" ? bboxTransform(crs!, "EPSG:4326") : undefined;
      if (cutoff !== undefined) for (let y = 0; y < height; y++) {
        let cnt = 0; for (let x = 0; x < width; x++) if (index[y * width + x] > cutoff) cnt++;
        if (!cnt) continue; countAbove += cnt;
        if (frame === "geographic") { const [lon0, lat0] = toWgs84 ? toWgs84([bbox[0], bbox[3] - (y + 1) * dy]) : [bbox[0], bbox[3] - (y + 1) * dy], [lon1, lat1] = toWgs84 ? toWgs84([bbox[0] + dx, bbox[3] - y * dy]) : [bbox[0] + dx, bbox[3] - y * dy]; areaAbove += cnt * R2 * Math.abs(lon1 - lon0) * DEG * Math.abs(Math.sin(lat1 * DEG) - Math.sin(lat0 * DEG)); }
        else areaAbove += cnt * dx * dy;
      }
      const unit = cutoff === undefined ? "" : frame === "pixel" ? "px" : frame === "geographic" ? "m" : vectorSpace(undefined, frame, crs).unit;
      const tiffBuf = writeIndex(index, r.metadata), file = product(pi, ctx, "计算遥感指数", "artifacts", "tif", tiffBuf), stats = statistics(index, null);
      let bboxWgs84: [number, number, number, number] | undefined; if (crs) try { bboxWgs84 = [...reprojectBox(bbox, crs, "EPSG:4326")]; } catch { /* offline */ }
      const asset = record(pi, ctx, { kind: "raster", localPath: file.path, taskId: file.taskId, dataRole: "quantitative", spatial: { frame, crs, width, height, bbox: [...bbox], bboxWgs84, pixelSize: [dx, dy], fileSize: tiffBuf.byteLength, blockBytes: index.byteLength, isCog: false, overviewLevels: [] }, spectral: { bandCount: 1, dtype: "float32", hasAlpha: false, nodata: NaN, displayRanges: [stats.quantiles && stats.quantiles[0] < stats.quantiles[2] ? [stats.quantiles[0], stats.quantiles[2]] : null], validRatio: stats.count / index.length }, notes: "中间指数结果", producedBy: { tool: "geo_index", toolCallId, args } });
      return answer({ asset, statistics: stats, sample: r.metadata, ...(cutoff === undefined ? {} : { threshold: cutoff, countAbove, areaAbove, areaUnit: unit + "²" }) });
    },
  });
  pi.registerTool({
    name: "geo_vector_measure", label: "矢量测量", description: "计算面积、长度、质心与范围。经纬度使用大地测量；投影/像素平面输出原单位。",
    parameters: Type.Object({ asset: Asset, ...spaceArgs, pixelSize: Opt(Type.Array(Type.Number({ exclusiveMinimum: 0 }), { minItems: 2, maxItems: 2, description: "实际米/像元，按横向和纵向给出" })), geodesic: Opt(Type.Boolean({ description: "另计算投影矢量的大地长度和面积" })) }),
    async execute(_id, args, _s, _u, ctx) {
      const { data, space } = await loadVec(ctx, args.asset, args), measured = measureVector(data, space);
      if (space.frame === "pixel" && args.pixelSize) { if (args.pixelSize.length !== 2) throw Error("pixelSize 应为 [dx, dy]"); const [dx, dy] = args.pixelSize, scaled = structuredClone(data); coordEach(scaled, (p) => { p[0] *= dx; p[1] *= dy; }); const m = measureVector(scaled, space); return answer({ ...measured, areaM2: m.area, lengthM: m.length }); }
      if (space.frame === "projected" && args.geodesic) { const m = measureVector(transformVector(data, space.crs!, "EPSG:4326"), vectorSpace(undefined, "geographic", "EPSG:4326")); return answer({ ...measured, areaM2: m.area, lengthM: m.length }); }
      return answer(measured);
    },
  });
  pi.registerTool({
    name: "geo_vector_relate", label: "矢量空间关系", description: "计算包含、在内、相交、距离或缓冲。两个输入需有明确的坐标框架。",
    parameters: Type.Object({ asset: Asset, other: Opt(Asset), op: StrEnum(["intersects", "contains", "within", "distance", "buffer"]), radius: Opt(Type.Number()), ...spaceArgs, otherFrame: Opt(Frame), otherCrs: Opt(Type.String()) }),
    async execute(_id, args, _s, _u, ctx) {
      const a = await loadVec(ctx, args.asset, args); let b;
      if (args.other) {
        const other = resolveInput(ctx, args.other, true), same = a.path === other.path;
        if (!same && !args.otherFrame && !other.asset?.spatial?.frame) throw Error("请为第二个矢量声明 otherFrame 和适用的 otherCrs，或先登记坐标框架");
        const sp = same && args.otherFrame === undefined && args.otherCrs === undefined ? a.space : vectorSpace(other.asset, args.otherFrame ?? (same ? a.space.frame : undefined), args.otherCrs);
        if ((sp.frame === "pixel") !== (a.space.frame === "pixel")) throw Error("像素与地理坐标系不能直接比较");
        b = await readVector(other.path); if (sp.crs && sp.crs !== a.space.crs) b = transformVector(b, sp.crs, a.space.crs!);
      }
      return answer(relateVector(args.op, a.data, a.space, b, args.radius));
    },
  });
  pi.registerTool({
    name: "geo_vector_io", label: "矢量读写", description: "按属性筛选 GeoJSON，返回数量、属性字段和样例，可将结果登记为新的项目文件。",
    parameters: Type.Object({ asset: Asset, filter: Opt(Type.Object({ field: Type.String(), equals: Type.Union([Type.String(), Type.Boolean(), Type.Number(), Type.Null()]) })), write: Opt(Type.Boolean()), ...spaceArgs }),
    async execute(toolCallId, args, _s, _u, ctx) {
      const input = resolveInput(ctx, args.asset), data = await readVector(input.path, true);
      if (args.filter) data.features = data.features.filter((f) => f.properties?.[args.filter!.field] === args.filter!.equals);
      const keys = new Set<string>(); for (const f of data.features) for (const k of Object.keys(f.properties ?? {})) keys.add(k);
      const summary = { count: data.features.length, fields: [...keys], sample: data.features.slice(0, 5).map((f) => f.properties) };
      if (!args.write) return answer({ ...summary, asset: input.asset });
      const sp = vectorSpace(input.asset, args.frame, args.crs), file = product(pi, ctx, "筛选矢量", "artifacts", "geojson", JSON.stringify(data));
      return answer({ ...summary, asset: record(pi, ctx, { kind: "vector", localPath: file.path, taskId: file.taskId, dataRole: input.asset?.dataRole, spatial: { frame: sp.frame, crs: sp.crs }, producedBy: { tool: "geo_vector_io", toolCallId, args } }) });
    },
  });
  pi.registerTool({
    name: "geo_coords", label: "坐标转换", description: "转换 EPSG 坐标、原图像素 pixel、视图像素 view。像素坐标为自左上角起算的像元边界。",
    parameters: Type.Object({ point, from: Type.String(), to: Type.String(), asset: Opt(Asset), viewId: Opt(Asset) }),
    async execute(_id, args, _s, _u, ctx) {
      if (args.point.length !== 2) throw Error("point 应为 [x, y]");
      const special = (s: string) => s === "view" || s === "pixel";
      if (!special(args.from) && !special(args.to)) return answer({ from: args.from, to: args.to, point: bboxTransform(args.from, args.to)(args.point) });
      const view = args.viewId ? getAsset(ctx.cwd, args.viewId) : undefined, parent = view?.spatial?.parentTransform;
      if ((args.from === "view" || args.to === "view") && (!view || !parent)) throw Error("视图坐标转换需要有效 viewId");
      const ref = parent?.parentId ?? args.asset; if (!ref) throw Error("需要原图 asset 或 viewId");
      const src = getAsset(ctx.cwd, ref), sp = (src?.spatial?.bbox ? src : await inspect(pi, ctx, ref)).spatial!;
      const [left, bottom, right, top] = sp.bbox!, dx = (right - left) / sp.width!, dy = (top - bottom) / sp.height!;
      const [x, sx, kx, y, ky, sy] = parent?.affine ?? [0, 1, 0, 0, 0, 1], det = sx * sy - kx * ky;
      if (!Number.isFinite(det) || !det) throw Error("父视图仿射变换不可逆");
      if ((!special(args.from) || !special(args.to)) && !sp.crs) throw Error("影像缺少 CRS，仅可转换像素坐标");
      let [px, py] = args.point;
      if (args.from === "view") [px, py] = [x + px * sx + py * kx, y + px * ky + py * sy];
      else if (args.from !== "pixel") { const [mx, my] = bboxTransform(args.from, sp.crs!)([px, py]); [px, py] = [(mx - left) / dx, (top - my) / dy]; }
      if (args.to === "view") [px, py] = [((px - x) * sy - (py - y) * kx) / det, ((py - y) * sx - (px - x) * ky) / det];
      else if (args.to !== "pixel") [px, py] = bboxTransform(sp.crs!, args.to)([left + px * dx, top - py * dy]);
      return answer({ from: args.from, to: args.to, point: [px, py] });
    },
  });
}

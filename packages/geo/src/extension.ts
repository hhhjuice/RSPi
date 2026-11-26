import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeProjectFile } from "@rspi/core/paths";
import { Type } from "typebox";
import { PNG } from "pngjs";
import { area, bboxPolygon, booleanPointInPolygon } from "@turf/turf";
import type { Polygon, MultiPolygon } from "geojson";
import { renderRasterView } from "./view/index.js";
import { categoryColor } from "./view/samples.js";
import { drawGrid, drawMask, drawVector } from "./view/overlay.js";
import { bboxTransform } from "./crs/index.js";
import { readVector, transformVector, vectorSpace } from "./vector.js";
import { calculateIndex, indexNames, inspectRaster, samplesFor, statistics, writeIndex } from "./raster.js";
import { registerVectorTools } from "./vector-tools.js";
import { answer, Asset, Bands, inspect, options, product, record, Region, resolveInput } from "./tools.js";

async function visionDescription(ctx: ExtensionContext, ref: string, png: Buffer, signal?: AbortSignal) {
  const split = ref.indexOf("/");
  const model =
    split > 0
      ? ctx.modelRegistry.find(ref.slice(0, split), ref.slice(split + 1))
      : ctx.modelRegistry.getAvailable().find((candidate) => candidate.id === ref);
  if (!model?.input.includes("image")) return "所配置的视觉模型不可用：" + ref;
  try {
    const result = await ctx.modelRegistry
      .streamSimple(
        model,
        {
          messages: [
            {
              role: "user",
              timestamp: Date.now(),
              content: [
                { type: "text", text: "请简要描述此遥感显示图中的可见特征。定量判断以原始栅格为准。" },
                { type: "image", mimeType: "image/png", data: png.toString("base64") },
              ],
            },
          ],
        },
        { signal, maxTokens: 512 },
      )
      .result();
    return (
      result.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n") || "视觉模型未返回描述"
    );
  } catch {
    signal?.throwIfAborted();
    return "视觉模型请求未完成，可使用已登记的视图";
  }
}

export default function geo(pi: ExtensionAPI) {
  pi.registerTool({
    name: "geo_inspect",
    label: "勘查栅格",
    description: "读取 GeoTIFF 空间、波段、概览与首波段抽样有效率，并登记本地资产。",
    parameters: Type.Object({ asset: Asset }),
    async execute(_id, args, _signal, _update, ctx) {
      return answer(await inspect(pi, ctx, args.asset));
    },
  });

  pi.registerTool({
    name: "geo_view",
    label: "查看影像",
    description: "生成定位 PNG。window 是原图像素 [x,y,w,h]；bbox 为范围边界；波段从 1 开始。",
    parameters: Type.Object({
      asset: Asset,
      mode: Type.Union([Type.Literal("overview"), Type.Literal("window"), Type.Literal("bbox")]),
      ...Region,
      bands: Type.Optional(Bands),
      stretch: Type.Optional(
        Type.Union([
          Type.Literal("rgb_percentile"),
          Type.Literal("false_color"),
          Type.Literal("sar_db"),
          Type.Literal("categorical"),
        ]),
      ),
      grid: Type.Optional(Type.Boolean()),
      overlays: Type.Optional(
        Type.Array(
          Type.Object({
            asset: Asset,
            style: Type.Optional(
              Type.Object({
                color: Type.Optional(Type.String({ pattern: "^#[a-fA-F0-9]{6}$" })),
                opacity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
                fill: Type.Optional(Type.Boolean()),
              }),
            ),
          }),
          { maxItems: 8 },
        ),
      ),
    }),
    async execute(toolCallId, args, signal, _update, ctx) {
      const input = resolveInput(ctx, args.asset);
      const parent =
        input.asset?.spectral && input.asset.spatial?.bbox ? input.asset : await inspect(pi, ctx, args.asset);
      if (
        (args.mode === "window" && !args.window) ||
        (args.mode === "bbox" && !args.bbox) ||
        (args.mode === "overview" && (args.window || args.bbox))
      )
        throw Error("mode 与窗口范围不匹配");
      if (args.stretch === "false_color" && args.bands?.length !== 3) throw Error("假彩色需要指定三个波段");
      if (args.stretch === "categorical" && (args.bands?.length ?? 1) !== 1)
        throw Error("分类渲染使用一个波段");
      const opt = {
        ...options(args),
        bands: args.bands ?? (args.stretch === "categorical" ? [1] : undefined),
        stretch: args.stretch,
      };
      const result = await renderRasterView(input.path, opt);
      const meta = result.metadata;
      let png = result.png;
      const grid = args.grid ?? (args.mode === "overview" && meta.width >= 96 && meta.height >= 64);
      if (args.overlays?.length || grid) {
        const image = PNG.sync.read(png);
        for (const overlay of args.overlays ?? []) {
          const source = resolveInput(ctx, overlay.asset);
          if (source.asset?.kind === "vector" || /\.(geojson|json)$/i.test(source.path)) {
            const crs = source.asset?.spatial ? source.asset.spatial.crs : meta.crs ? "EPSG:4326" : null;
            drawVector(image, await readVector(source.path), meta, crs, overlay.style ?? {});
          } else {
            const mask = await renderRasterView(source.path, {
              mode: "window",
              bbox: meta.bbox,
              bboxCrs: meta.crs ?? "pixel",
              bands: [1],
              maxSize: opt.maxSize,
              mask: true,
            });
            drawMask(image, PNG.sync.read(mask.png), meta, mask.metadata, overlay.style ?? {});
          }
        }
        if (grid) drawGrid(image, meta);
        png = PNG.sync.write(image);
      }
      const file = product(pi, ctx, "查看遥感影像", "views", "png", png);
      const [x, y, w, h] = meta.pixelWindow;
      const assetId = "v-" + file.id;
      const details = {
        ...meta,
        viewId: assetId,
        assetId,
        parentAssetId: parent.assetId,
        path: file.path,
        ...(args.stretch === "categorical"
          ? { legend: Array.from({ length: 10 }, (_, i) => ({ classModulo10: i, rgb: categoryColor(i) })) }
          : {}),
      };
      const mapping = file.path.replace(/\.png$/, ".json");
      writeProjectFile(ctx.cwd, mapping, JSON.stringify(details));
      record(pi, ctx, {
        assetId,
        localPath: file.path,
        taskId: file.taskId,
        kind: "image",
        dataRole: "display_only",
        companions: [mapping],
        spatial: {
          frame: meta.frame,
          crs: meta.crs,
          width: meta.width,
          height: meta.height,
          bbox: [...meta.bbox],
          parentTransform: {
            parentId: parent.assetId,
            affine: [x, w / meta.width, 0, y, 0, h / meta.height],
          },
        },
        producedBy: { tool: "geo_view", toolCallId, args },
      });
      const text = { type: "text" as const, text: JSON.stringify(details) };
      if (ctx.model?.input.includes("image"))
        return {
          details,
          content: [text, { type: "image" as const, mimeType: "image/png", data: png.toString("base64") }],
        };
      if (input.config.roles.vision) {
        const description = await visionDescription(ctx, input.config.roles.vision, png, signal);
        return {
          details: { ...details, description },
          content: [text, { type: "text" as const, text: description }],
        };
      }
      return { details, content: [text] };
    },
  });

  pi.registerTool({
    name: "geo_band_stats",
    label: "波段统计",
    description: "按窗口或矢量 AOI 抽样，计算有效像元的最小值、最大值、均值、分位数和直方图。",
    parameters: Type.Object({
      asset: Asset,
      bands: Type.Optional(Bands),
      aoi: Type.Optional(Asset),
      ...Region,
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const input = resolveInput(ctx, args.asset, true);
      const source = args.aoi ? resolveInput(ctx, args.aoi, true) : undefined;
      const r = await samplesFor(
        input.path,
        { ...options(args), maxSize: Math.min(args.maxSize ?? 256, 512) },
        args.bands,
      );
      if (source) {
        const aoi = await readVector(source.path);
        const space = source.asset?.spatial ?? { frame: "geographic", crs: "EPSG:4326" };
        if (
          (!space.crs && space.frame !== "pixel") ||
          (!!space.crs !== !!r.metadata.crs && space.frame !== "pixel")
        )
          throw Error("AOI 坐标框架与栅格不兼容");
        const geom =
          space.crs && space.crs !== r.metadata.crs ? transformVector(aoi, space.crs, r.metadata.crs!) : aoi;
        const polygons = geom.features
          .map((f) => f.geometry)
          .filter((g): g is Polygon | MultiPolygon => g?.type === "Polygon" || g?.type === "MultiPolygon");
        if (!polygons.length) throw Error("AOI 需要多边形");
        const {
          bbox,
          width,
          height,
          pixelWindow: [l, t, w, h],
        } = r.metadata;
        for (let i = 0; i < width * height; i++) {
          const u = ((i % width) + 0.5) / width,
            v = (Math.floor(i / width) + 0.5) / height;
          const p =
            space.frame === "pixel"
              ? [l + u * w, t + v * h]
              : [bbox[0] + u * (bbox[2] - bbox[0]), bbox[3] - v * (bbox[3] - bbox[1])];
          if (!polygons.some((poly) => booleanPointInPolygon(p, poly)))
            r.data.forEach((b) => {
              b[i] = NaN;
            });
        }
      }
      return answer({
        sample: r.metadata,
        bands: r.data.map((v, i) => ({ band: r.bands[i], ...statistics(v, r.nodata) })),
      });
    },
  });

  pi.registerTool({
    name: "geo_index",
    label: "计算遥感指数",
    description:
      "小窗口指数。波段顺序 NDVI/SAVI NIR,Red；NDWI Green,NIR；MNDWI Green,SWIR；NDBI SWIR,NIR；EVI NIR,Red,Blue。scale 用于把 DN 转为反射率。",
    parameters: Type.Object({
      asset: Asset,
      index: Type.Union(indexNames.map((v) => Type.Literal(v))),
      bands: Bands,
      scale: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      threshold: Type.Optional(Type.Number()),
      ...Region,
    }),
    async execute(toolCallId, args, _signal, _update, ctx) {
      const input = resolveInput(ctx, args.asset, true);
      if (args.bands.length !== (args.index === "EVI" ? 3 : 2)) throw Error("波段数与指数不匹配");
      const opt = options(args);
      const r = await samplesFor(
        input.path,
        opt,
        args.bands,
        Math.min(16_000_000, input.config.limits.geoIndexMaxPixels),
      );
      const index = calculateIndex(args.index, r.data, r.nodata, args.scale ?? 1);
      const { bbox, crs, width, height, frame } = r.metadata;
      const dx = (bbox[2] - bbox[0]) / width,
        dy = (bbox[3] - bbox[1]) / height;
      let areaAbove = 0,
        countAbove = 0;
      const cutoff = args.threshold;
      const toWgs84 =
        cutoff !== undefined && frame === "geographic" ? bboxTransform(crs!, "EPSG:4326") : undefined;
      if (cutoff !== undefined)
        for (let y = 0; y < height; y++) {
          let count = 0;
          for (let x = 0; x < width; x++) if (index[y * width + x] > cutoff) count++;
          countAbove += count;
          if (toWgs84) {
            const a = toWgs84([bbox[0], bbox[3] - (y + 1) * dy]),
              b = toWgs84([bbox[0] + dx, bbox[3] - y * dy]);
            areaAbove += count * area(bboxPolygon([a[0], a[1], b[0], b[1]]));
          } else areaAbove += count * dx * dy;
        }
      const unit =
        cutoff === undefined
          ? ""
          : frame === "pixel"
            ? "px"
            : frame === "geographic"
              ? "m"
              : vectorSpace(undefined, frame, crs).unit;
      const file = product(pi, ctx, "计算遥感指数", "artifacts", "tif", writeIndex(index, r.metadata));
      const info = await inspectRaster(resolveInput(ctx, file.path).path);
      const asset = record(pi, ctx, {
        kind: "raster",
        localPath: file.path,
        taskId: file.taskId,
        dataRole: "quantitative",
        ...info,
        notes: "中间指数结果",
        producedBy: { tool: "geo_index", toolCallId, args },
      });
      return answer({
        asset,
        statistics: statistics(index, null),
        sample: r.metadata,
        ...(cutoff === undefined ? {} : { threshold: cutoff, countAbove, areaAbove, areaUnit: unit + "²" }),
      });
    },
  });
  registerVectorTools(pi);
}

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { coordEach } from "@turf/turf";
import { getAsset } from "@rspi/core";
import { Type } from "typebox";
import { bboxTransform } from "./crs/index.js";
import { answer, Asset, Frame, inspect, product, record, resolveInput } from "./tools.js";
import { measureVector, readVector, relateVector, transformVector, vectorSpace } from "./vector.js";

const spaceArgs = { frame: Type.Optional(Frame), crs: Type.Optional(Type.String()) };
const point = Type.Array(Type.Number(), { minItems: 2, maxItems: 2, description: "坐标 [x, y]" });
async function vector(
  ctx: ExtensionContext,
  ref: string,
  args: { frame?: "geographic" | "pixel" | "projected"; crs?: string },
) {
  const input = resolveInput(ctx, ref, true);
  const space = vectorSpace(input.asset, args.frame, args.crs);
  return { data: await readVector(input.path), space, path: input.path };
}

export function registerVectorTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: "geo_vector_measure",
    label: "矢量测量",
    description: "计算面积、长度、质心与范围。经纬度使用大地测量；投影/像素平面输出原单位。",
    parameters: Type.Object({
      asset: Asset,
      ...spaceArgs,
      pixelSize: Type.Optional(
        Type.Array(Type.Number({ exclusiveMinimum: 0 }), {
          minItems: 2,
          maxItems: 2,
          description: "实际米/像元，按横向和纵向给出",
        }),
      ),
      geodesic: Type.Optional(Type.Boolean({ description: "另计算投影矢量的大地长度和面积" })),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const { data, space } = await vector(ctx, args.asset, args);
      const measured = measureVector(data, space);
      if (space.frame === "pixel" && args.pixelSize) {
        if (args.pixelSize.length !== 2) throw Error("pixelSize 应为 [dx, dy]");
        const [dx, dy] = args.pixelSize;
        const scaled = structuredClone(data);
        coordEach(scaled, (p) => {
          p[0] *= dx;
          p[1] *= dy;
        });
        const metric = measureVector(scaled, space);
        return answer({ ...measured, areaM2: metric.area, lengthM: metric.length });
      }
      if (space.frame === "projected" && args.geodesic) {
        const geo = transformVector(data, space.crs!, "EPSG:4326");
        const metric = measureVector(geo, vectorSpace(undefined, "geographic", "EPSG:4326"));
        return answer({ ...measured, areaM2: metric.area, lengthM: metric.length });
      }
      return answer(measured);
    },
  });
  pi.registerTool({
    name: "geo_vector_relate",
    label: "矢量空间关系",
    description: "计算包含、在内、相交、距离或缓冲。两个输入需有明确的坐标框架。",
    parameters: Type.Object({
      asset: Asset,
      other: Type.Optional(Asset),
      op: Type.Union([
        Type.Literal("intersects"),
        Type.Literal("contains"),
        Type.Literal("within"),
        Type.Literal("distance"),
        Type.Literal("buffer"),
      ]),
      radius: Type.Optional(Type.Number()),
      ...spaceArgs,
      otherFrame: Type.Optional(Frame),
      otherCrs: Type.Optional(Type.String()),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      const a = await vector(ctx, args.asset, args);
      let b: Awaited<ReturnType<typeof readVector>> | undefined;
      if (args.other) {
        const other = resolveInput(ctx, args.other, true);
        const sameFile = a.path === other.path;
        if (!sameFile && !args.otherFrame && !other.asset?.spatial?.frame)
          throw Error("请为第二个矢量声明 otherFrame 和适用的 otherCrs，或先登记坐标框架");
        const space = sameFile && args.otherFrame === undefined && args.otherCrs === undefined
          ? a.space
          : vectorSpace(other.asset, args.otherFrame ?? (sameFile ? a.space.frame : undefined), args.otherCrs);
        if ((space.frame === "pixel") !== (a.space.frame === "pixel"))
          throw Error("像素与地理坐标系不能直接比较");
        b = await readVector(other.path);
        if (space.crs && space.crs !== a.space.crs) b = transformVector(b, space.crs, a.space.crs!);
      }
      return answer(relateVector(args.op, a.data, a.space, b, args.radius));
    },
  });
  pi.registerTool({
    name: "geo_vector_io",
    label: "矢量读写",
    description: "按属性筛选 GeoJSON，返回数量、属性字段和样例，可将结果登记为新的项目文件。",
    parameters: Type.Object({
      asset: Asset,
      filter: Type.Optional(
        Type.Object({
          field: Type.String(),
          equals: Type.Union([Type.String(), Type.Boolean(), Type.Number(), Type.Null()]),
        }),
      ),
      write: Type.Optional(Type.Boolean()),
      ...spaceArgs,
    }),
    async execute(toolCallId, args, _signal, _update, ctx) {
      const input = resolveInput(ctx, args.asset);
      const data = await readVector(input.path);
      if (args.filter) {
        const { field, equals } = args.filter;
        data.features = data.features.filter((f) => f.properties?.[field] === equals);
      }
      const keys = new Set<string>();
      for (const f of data.features) for (const key of Object.keys(f.properties ?? {})) keys.add(key);
      const summary = {
        count: data.features.length,
        fields: [...keys],
        sample: data.features.slice(0, 5).map((f) => f.properties),
      };
      if (!args.write) return answer({ ...summary, asset: input.asset });
      const space = vectorSpace(input.asset, args.frame, args.crs);
      const file = product(pi, ctx, "筛选矢量", "artifacts", "geojson", JSON.stringify(data));
      const asset = record(pi, ctx, {
        kind: "vector",
        localPath: file.path,
        taskId: file.taskId,
        dataRole: input.asset?.dataRole,
        spatial: { frame: space.frame, crs: space.crs },
        producedBy: { tool: "geo_vector_io", toolCallId, args },
      });
      return answer({ ...summary, asset });
    },
  });

  pi.registerTool({
    name: "geo_coords",
    label: "坐标转换",
    description: "转换 EPSG 坐标、原图像素 pixel、视图像素 view。像素坐标为自左上角起算的像元边界。",
    parameters: Type.Object({
      point,
      from: Type.String(),
      to: Type.String(),
      asset: Type.Optional(Asset),
      viewId: Type.Optional(Asset),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      if (args.point.length !== 2) throw Error("point 应为 [x, y]");
      const coord: [number, number] = [args.point[0], args.point[1]];
      const special = (s: string) => s === "view" || s === "pixel";
      if (!special(args.from) && !special(args.to))
        return answer({ from: args.from, to: args.to, point: bboxTransform(args.from, args.to)(coord) });
      const view = args.viewId ? getAsset(ctx.cwd, args.viewId) : undefined;
      const parent = view?.spatial?.parentTransform;
      if ((args.from === "view" || args.to === "view") && (!view || !parent))
        throw Error("视图坐标转换需要有效 viewId");
      const ref = parent?.parentId ?? args.asset;
      if (!ref) throw Error("需要原图 asset 或 viewId");
      const source = getAsset(ctx.cwd, ref);
      const asset = source?.spatial?.bbox ? source : await inspect(pi, ctx, ref);
      const space = asset.spatial!;
      const [left, bottom, right, top] = space.bbox!;
      const dx = (right - left) / space.width!,
        dy = (top - bottom) / space.height!;
      const [x, sx, kx, y, ky, sy] = parent?.affine ?? [0, 1, 0, 0, 0, 1];
      const det = sx * sy - kx * ky;
      if (!Number.isFinite(det) || det === 0) throw Error("父视图仿射变换不可逆");
      if ((!special(args.from) || !special(args.to)) && !space.crs)
        throw Error("影像缺少 CRS，仅可转换像素坐标");
      let [px, py] = args.point;
      if (args.from === "view") {
        [px, py] = [x + px * sx + py * kx, y + px * ky + py * sy];
      } else if (args.from !== "pixel") {
        const [mx, my] = bboxTransform(args.from, space.crs!)([px, py]);
        px = (mx - left) / dx;
        py = (top - my) / dy;
      }
      if (args.to === "view") {
        [px, py] = [((px - x) * sy - (py - y) * kx) / det, ((py - y) * sx - (px - x) * ky) / det];
      } else if (args.to !== "pixel")
        [px, py] = bboxTransform(space.crs!, args.to)([left + px * dx, top - py * dy]);
      return answer({ from: args.from, to: args.to, point: [px, py] });
    },
  });
}

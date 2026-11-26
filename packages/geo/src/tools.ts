import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { relative, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAsset, getTaskDir, loadConfig, resolveAssetFile, upsertAsset } from "@rspi/core";
import { activeTaskId, ensureTask } from "@rspi/core/tasks";
import { writeProjectFile } from "@rspi/core/paths";
import type { GeoAsset } from "@rspi/protocol";
import { Type } from "typebox";
import { inspectRaster } from "./raster.js";
import type { Box, ViewOptions } from "./view/index.js";

export const Asset = Type.String({ minLength: 1, description: "已登记 assetId 或本地路径" });
export const Numbers = Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()]);
export const Region = {
  window: Type.Optional(Numbers),
  bbox: Type.Optional(Numbers),
  bboxCrs: Type.Optional(Type.String()),
  maxSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048 })),
};
export const Bands = Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: 32 });
export const Frame = Type.Union([
  Type.Literal("geographic"),
  Type.Literal("projected"),
  Type.Literal("pixel"),
]);
export function options(args: { window?: Box; bbox?: Box; bboxCrs?: string; maxSize?: number }): ViewOptions {
  if (args.window && args.bbox) throw Error("请选择 window 或 bbox");
  if (args.window) {
    const [x, y, w, h] = args.window;
    if (!args.window.every(Number.isInteger) || w < 1 || h < 1) throw Error("window 应为整数 x、y、宽、高");
    return { mode: "window", bbox: [x, y, x + w, y + h], bboxCrs: "pixel", maxSize: args.maxSize };
  }
  return {
    mode: args.bbox ? "window" : "overview",
    bbox: args.bbox,
    bboxCrs: args.bboxCrs,
    maxSize: args.maxSize,
  };
}
export function resolveInput(ctx: ExtensionContext, ref: string, quantitative = false) {
  const config = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() }).config;
  const roots = config.web.dataRoots;
  const asset = getAsset(ctx.cwd, ref);
  if (quantitative && asset?.dataRole === "display_only")
    throw Error("display_only 资产仅供展示，定量计算需要原始资产");
  const path = resolveAssetFile(ctx.cwd, asset?.localPath ?? ref, roots);
  return { asset, path, roots, config };
}
export function record(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  asset: Omit<GeoAsset, "assetId"> & { assetId?: string },
  roots?: string[],
) {
  const result = upsertAsset(ctx.cwd, asset, roots);
  pi.appendEntry("rspi-asset", result);
  return result;
}
export async function inspect(pi: ExtensionAPI, ctx: ExtensionContext, ref: string, quantitative = false) {
  const { asset, path, roots } = resolveInput(ctx, ref, quantitative);
  const info = await inspectRaster(path);
  return record(
    pi,
    ctx,
    {
      ...asset,
      localPath: path,
      kind: "raster",
      dataRole: asset?.dataRole,
      taskId: asset?.taskId ?? activeTaskId(ctx),
      spatial: { ...asset?.spatial, ...info.spatial },
      spectral: { ...asset?.spectral, ...info.spectral },
    },
    roots,
  );
}
export function product(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  goal: string,
  subdir: string,
  extension: string,
  data: Uint8Array | string,
) {
  const task = ensureTask(pi, ctx, goal);
  const id = randomUUID();
  let dir = getTaskDir(ctx.cwd, task.taskId);
  if (process.env.RSPI_SUBAGENT === "1") {
    const step = process.env.RSPI_STEP_ID;
    if (!step || !/^[a-zA-Z0-9_-]+$/.test(step)) throw Error("子会话缺少有效步骤 ID");
    dir = join(dir, "steps", step);
    if (
      !process.env.RSPI_STEP_DIR ||
      realpathSync(resolve(ctx.cwd, process.env.RSPI_STEP_DIR)) !== realpathSync(dir)
    )
      throw Error("步骤目录与任务不匹配");
  }
  const path = relative(ctx.cwd, join(dir, subdir, id + "." + extension));
  writeProjectFile(ctx.cwd, path, data);
  return { id, path, taskId: task.taskId };
}
export function answer<T>(details: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

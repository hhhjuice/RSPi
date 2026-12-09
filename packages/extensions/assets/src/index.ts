import { statSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GeoAsset } from "@rspi/protocol";
import {
  getAsset,
  listProjectAssets,
  loadConfig,
  resolveAssetFile,
  upsertAsset,
} from "@rspi/core";
import { activeTaskId, currentPlan } from "@rspi/core/tasks";
import { Type } from "typebox";

const text = Type.String({ minLength: 1 });
const optionalText = Type.Optional(text);
const OUTPUT_FIELD_PATTERNS = ["output*", "out_*", "dest*"];
const VIEWING_TOOLS = new Set([
  "view",
  "preview",
  "thumbnail",
  "inspect",
  "describe",
  "get_metadata",
  "render",
]);
const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  details: data,
});
const settings = (ctx: ExtensionContext) =>
  loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() }).config;
const serverName = (name: string) => /^mcp__(.+?)__/.exec(name)?.[1];

function summary(asset: GeoAsset) {
  const geo = asset.spatial,
    bands = asset.spectral;
  return [
    asset.assetId,
    asset.kind,
    asset.dataRole,
    asset.localPath,
    geo?.crs,
    bands && bands.bandCount + "b " + bands.dtype,
    geo?.width && geo?.height && geo.width + "x" + geo.height,
  ]
    .filter(Boolean)
    .join(" ");
}

function collectStrings(
  obj: Record<string, unknown> | unknown[],
  skip: string[],
  visit: (value: string) => void,
) {
  const isArray = Array.isArray(obj);
  for (const [key, value] of Object.entries(obj)) {
    if (!isArray && skip.some((pattern) => matchesGlob(key.toLowerCase(), pattern.toLowerCase()))) {
      continue;
    }
    if (typeof value === "string") visit(value);
    else if (value && typeof value === "object")
      collectStrings(value as Record<string, unknown> | unknown[], skip, visit);
  }
}

export default function assets(pi: ExtensionAPI) {
  const emit = (asset: GeoAsset) => pi.appendEntry("rspi-asset", asset);
  pi.registerTool({
    name: "asset_list",
    label: "资产列表",
    description: "按任务、类型或关键词查询项目资产。",
    parameters: Type.Object({ taskId: optionalText, kind: optionalText, q: optionalText }),
    async execute(_, args, _signal, _update, ctx) {
      const assets = listProjectAssets(ctx.cwd, args.taskId).filter(
        (a) =>
          (!args.kind || a.kind === args.kind) &&
          (!args.q || (summary(a) + " " + (a.notes ?? "")).toLowerCase().includes(args.q.toLowerCase())),
      );
      return json(assets.map(summary));
    },
  });
  pi.registerTool({
    name: "asset_info",
    label: "资产详情",
    description: "查看资产 ID 或文件路径对应的完整账本记录。",
    parameters: Type.Object({ asset: text }),
    async execute(_, args, _signal, _update, ctx) {
      const asset = getAsset(ctx.cwd, args.asset);
      if (!asset) throw new Error("找不到资产 " + args.asset);
      return json(asset);
    },
  });
  pi.registerTool({
    name: "asset_annotate",
    label: "标注资产",
    description: "标注已登记资产的用途、波段语义和备注。",
    parameters: Type.Object({
      asset: text,
      dataRole: Type.Optional(
        Type.Union([
          Type.Literal("quantitative"),
          Type.Literal("categorical"),
          Type.Literal("display_only"),
          Type.Literal("metadata"),
        ]),
      ),
      bandSemantics: Type.Optional(Type.Array(text)),
      notes: Type.Optional(Type.String()),
    }),
    async execute(_, args, _signal, _update, ctx) {
      const prior = getAsset(ctx.cwd, args.asset);
      if (!prior) throw new Error("找不到资产 " + args.asset);
      if (args.bandSemantics && args.bandSemantics.length !== prior.spectral?.bandCount)
        throw new Error("请先勘查波段，并为每个波段指定语义");
      if (prior.producedBy?.tool === "geo_view" && args.dataRole && args.dataRole !== "display_only")
        throw new Error("视图产物只能标注为 display_only");
      const asset = upsertAsset(ctx.cwd, {
        assetId: prior.assetId,
        kind: prior.kind,
        dataRole: args.dataRole,
        notes: args.notes,
        spectral:
          args.bandSemantics && prior.spectral
            ? { ...prior.spectral, bandSemantics: args.bandSemantics }
            : undefined,
      });
      emit(asset);
      return json(asset);
    },
  });
  pi.on("before_agent_start", (event, ctx) => {
    const plan = currentPlan(ctx);
    const task = activeTaskId(ctx);
    const relevant = new Map<string, GeoAsset>();
    const inputs = [...(plan?.inputs ?? []), ...(plan?.steps.flatMap((step) => step.inputs ?? []) ?? [])];
    for (const input of new Set(inputs)) {
      const asset = getAsset(ctx.cwd, input);
      if (asset) relevant.set(asset.assetId, asset);
    }
    if (task) for (const asset of listProjectAssets(ctx.cwd, task)) relevant.set(asset.assetId, asset);
    if (relevant.size)
      event.systemPromptOptions.sections.rspi_assets = [...relevant.values()]
        .slice(0, 40)
        .map(summary)
        .join("\n");
  });
  pi.on("tool_call", (event, ctx) => {
    const server = serverName(event.toolName);
    if (!server && !["geo_index", "geo_band_stats"].includes(event.toolName)) return;
    // Local inspection and viewing may consume display images. Treat remote computation
    // as quantitative unless the tool is an explicitly recognized view/metadata reader.
    const tool = server ? event.toolName.slice(("mcp__" + server + "__").length) : event.toolName;
    if (VIEWING_TOOLS.has(tool.toLowerCase())) return;
    const config = settings(ctx);
    const assets = listProjectAssets(ctx.cwd);
    try {
      collectStrings(event.input, OUTPUT_FIELD_PATTERNS, (value) => {
        const exact = assets.find((a) => a.assetId === value || a.localPath === value);
        let path: string | undefined;
        if (!exact && value && !value.includes("\0") && value.length < 4096) {
          const absolute = resolve(ctx.cwd, value);
          try {
            if (statSync(absolute, { throwIfNoEntry: false })?.isFile()) {
              path = resolveAssetFile(ctx.cwd, absolute, config.web.dataRoots);
            }
          } catch {
            // 仅反查账本中的 display_only 资产；外部或无权限路径交由目标工具自身校验。
          }
        }
        const asset = exact ?? (path ? getAsset(ctx.cwd, path) : undefined);
        if (asset?.dataRole === "display_only" || asset?.producedBy?.tool === "geo_view") {
          throw new Error(asset.assetId + " 是 display_only，不能用于定量工具 " + tool);
        }
      });
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

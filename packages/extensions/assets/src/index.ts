import { matchesGlob } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configFor, getAsset, isDisplayOnlyRef, listAssetsByIdsOrTask, listProjectAssets, stringEnum, toolJson, upsertAsset } from "@rspi/core";
import { activeTaskId, currentPlan } from "@rspi/core/tasks";
import type { GeoAsset } from "@rspi/protocol";
import { Type } from "typebox";

const text = Type.String({ minLength: 1 }), optText = Type.Optional(text);
const OUT_KEYS = ["output*", "out_*", "dest*"], VIEW_TOOLS = new Set(["view", "preview", "thumbnail", "inspect", "describe", "get_metadata", "render"]);
const summary = (a: GeoAsset) => [a.assetId, a.kind, a.dataRole, a.localPath, a.spatial?.crs, a.spectral && `${a.spectral.bandCount}b ${a.spectral.dtype}`, a.spatial?.width && a.spatial?.height && `${a.spatial.width}x${a.spatial.height}`].filter(Boolean).join(" ");

function collectStrings(obj: Record<string, unknown> | unknown[], visit: (v: string) => void) {
  const isArr = Array.isArray(obj);
  for (const [k, v] of Object.entries(obj)) {
    if (!isArr && OUT_KEYS.some((p) => matchesGlob(k.toLowerCase(), p))) continue;
    if (typeof v === "string") visit(v); else if (v && typeof v === "object") collectStrings(v as Record<string, unknown> | unknown[], visit);
  }
}

export default function assets(pi: ExtensionAPI) {
  pi.registerTool({ name: "asset_list", label: "资产列表", description: "按任务、类型或关键词查询项目资产。", parameters: Type.Object({ taskId: optText, kind: optText, q: optText }),
    async execute(_, a, _s, _u, ctx) { const q = a.q?.toLowerCase(); return toolJson(listProjectAssets(ctx.cwd, a.taskId).filter((x) => (!a.kind || x.kind === a.kind) && (!q || `${summary(x)} ${x.notes ?? ""}`.toLowerCase().includes(q))).map(summary)); } });
  pi.registerTool({ name: "asset_info", label: "资产详情", description: "查看资产 ID 或文件路径对应的完整账本记录。", parameters: Type.Object({ asset: text }),
    async execute(_, a, _s, _u, ctx) { const x = getAsset(ctx.cwd, a.asset); if (!x) throw new Error("找不到资产 " + a.asset); return toolJson(x); } });
  pi.registerTool({
    name: "asset_annotate", label: "标注资产", description: "标注已登记资产的用途、波段语义和备注。",
    parameters: Type.Object({ asset: text, dataRole: Type.Optional(stringEnum(["quantitative", "categorical", "display_only", "metadata"] as const)), bandSemantics: Type.Optional(Type.Array(text)), notes: Type.Optional(Type.String()) }),
    async execute(_, a, _s, _u, ctx) {
      const prior = getAsset(ctx.cwd, a.asset); if (!prior) throw new Error("找不到资产 " + a.asset);
      if (a.bandSemantics && a.bandSemantics.length !== prior.spectral?.bandCount) throw new Error("请先勘查波段，并为每个波段指定语义");
      if (prior.producedBy?.tool === "geo_view" && a.dataRole && a.dataRole !== "display_only") throw new Error("视图产物只能标注为 display_only");
      const asset = upsertAsset(ctx.cwd, { assetId: prior.assetId, kind: prior.kind, dataRole: a.dataRole, notes: a.notes, spectral: a.bandSemantics && prior.spectral ? { ...prior.spectral, bandSemantics: a.bandSemantics } : undefined });
      pi.appendEntry("rspi-asset", asset); return toolJson(asset);
    },
  });
  pi.on("before_agent_start", (ev, ctx) => {
    const plan = currentPlan(ctx), task = activeTaskId(ctx), refs = [...new Set([...(plan?.inputs ?? []), ...(plan?.steps.flatMap((s) => s.inputs ?? []) ?? [])])];
    const items = listAssetsByIdsOrTask(ctx.cwd, refs, task), seen = new Set(items.map((a) => a.assetId));
    for (const ref of refs) if (!seen.has(ref)) { const a = getAsset(ctx.cwd, ref); if (a && !seen.has(a.assetId)) { seen.add(a.assetId); items.push(a); } }
    if (items.length) ev.systemPromptOptions.sections.rspi_assets = items.slice(0, 40).map(summary).join("\n");
  });
  pi.on("tool_call", (ev, ctx) => {
    const srv = /^mcp__(.+?)__/.exec(ev.toolName)?.[1];
    if (!srv && ev.toolName !== "geo_index" && ev.toolName !== "geo_band_stats") return;
    const tool = srv ? ev.toolName.slice(srv.length + 7) : ev.toolName;
    if (VIEW_TOOLS.has(tool.toLowerCase())) return;
    const roots = configFor(ctx).web.dataRoots;
    try { collectStrings(ev.input, (v) => { const hit = isDisplayOnlyRef(ctx.cwd, v, roots); if (hit) throw new Error(`${hit} 是 display_only，不能用于定量工具 ${tool}`); }); }
    catch (e) { return { block: true, reason: e instanceof Error ? e.message : String(e) }; }
  });
}

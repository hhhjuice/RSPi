import { statSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GeoAsset } from "@rspi/protocol";
import {
  confirmPermission,
  downloadArtifact,
  getAsset,
  HttpTransferAdapter,
  listProjectAssets,
  loadConfig,
  resolveAssetFile,
  sessionPlanningReadOnly,
  sessionYolo,
  stageAssets,
  upsertAsset,
  type StageOptions,
} from "@rspi/core";
import { activeTaskId, currentPlan, ensureTask } from "@rspi/core/tasks";
import { Type } from "typebox";

const text = Type.String({ minLength: 1 });
const optionalText = Type.Optional(text);
const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  details: data,
});
const settings = (ctx: ExtensionContext) =>
  loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() }).config;
const serverName = (name: string) => /^mcp__(.+?)__/.exec(name)?.[1];
const live = (ref: NonNullable<GeoAsset["remoteRefs"]>[string]) =>
  ref.status === "ready" && (!ref.expiresAt || Date.parse(ref.expiresAt) > Date.now());

function summary(asset: GeoAsset) {
  const refs = Object.entries(asset.remoteRefs ?? {})
    .filter(([, ref]) => live(ref))
    .map(([server, ref]) => server + "=" + ref.handle);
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
    ...refs,
  ]
    .filter(Boolean)
    .join(" ");
}

function collectStrings(
  obj: Record<string, unknown> | unknown[],
  skip: string[],
  visit: (value: string, canStage: boolean, replace: (value: string) => void) => void,
  canStage = true,
) {
  for (const [key, value] of Object.entries(obj)) {
    const stageField = canStage && !skip.some((pattern) => matchesGlob(key.toLowerCase(), pattern.toLowerCase()));
    if (typeof value === "string")
      visit(value, stageField, (next) => {
        (obj as Record<string, unknown>)[key] = next;
      });
    else if (value && typeof value === "object")
      collectStrings(value as Record<string, unknown>, skip, visit, stageField);
  }
}

export default function assets(pi: ExtensionAPI) {
  const emit = (asset: GeoAsset) => pi.appendEntry("rspi-asset", asset);
  const planningCalls = new Set<string>();
  pi.on("session_start", () => { planningCalls.clear(); });
  pi.on("agent_settled", () => { planningCalls.clear(); });
  function stageOptions(ctx: ExtensionContext, signal?: AbortSignal): StageOptions {
    return {
      config: settings(ctx),
      taskId: activeTaskId(ctx),
      stepId: process.env.RSPI_STEP_ID ?? currentPlan(ctx)?.steps.find((s) => s.status === "running")?.id,
      signal: signal ?? ctx.signal,
      onAsset: emit,
      confirmUpload: (bytes, asset) =>
        sessionYolo(ctx.sessionManager)
          ? Promise.resolve(true)
          : confirmPermission(ctx, "上传 " + asset.assetId + "（" + bytes + " 字节）"),
    };
  }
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
  pi.registerTool({
    name: "asset_stage",
    label: "暂存资产",
    description: "登记并上传文件集，返回服务器真实句柄，已有句柄可直接复用。",
    parameters: Type.Object({
      assets: Type.Array(text, { minItems: 1 }),
      server: text,
      force: Type.Optional(Type.Boolean()),
    }),
    async execute(_, args, signal, update, ctx) {
      const { server } = args;
      let lastUpdate = 0;
      const staged = await stageAssets(ctx.cwd, args.assets, server, {
        ...stageOptions(ctx, signal),
        force: args.force,
        onProgress: (bytes, total) => {
          const now = Date.now();
          if (bytes !== total && now - lastUpdate < 150) return;
          lastUpdate = now;
          update?.({
            content: [{ type: "text", text: "上传 " + bytes + "/" + total }],
            details: { server, bytes, total },
          });
        },
      });
      return json({ server, assets: staged });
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
  pi.on("tool_call", async (event, ctx) => {
    const server = serverName(event.toolName);
    if (!server && !["geo_index", "geo_band_stats"].includes(event.toolName)) return;
    const planning = sessionPlanningReadOnly(ctx.sessionManager);
    if (server && planning) planningCalls.add(event.toolCallId);
    const config = settings(ctx);
    const contract =
      server && Object.hasOwn(config.transfer.servers, server) ? config.transfer.servers[server] : undefined;
    const assets = listProjectAssets(ctx.cwd);
    const patches: Array<{ value: string; replace: (v: string) => void }> = [];
    // Local inspection and viewing may consume display images. Treat remote computation
    // as quantitative unless the tool is an explicitly recognized view/metadata reader.
    const tool = server ? event.toolName.slice(("mcp__" + server + "__").length) : event.toolName;
    const viewing = [
      "view",
      "preview",
      "thumbnail",
      "inspect",
      "describe",
      "get_metadata",
      "render",
    ].includes(tool.toLowerCase());
    try {
      collectStrings(event.input, contract?.skipFields ?? ["output*", "out_*", "dest*"], (value, canStage, replace) => {
        if (viewing && !canStage) return;
        const handles = server ? assets.filter((a) => a.remoteRefs?.[server]?.handle === value) : [];
        const byHandle = handles[0];
        const exact = assets.find((a) => a.assetId === value || a.localPath === value);
        let path: string | undefined;
        if (!byHandle && !exact && value && !value.includes("\0") && value.length < 4096) {
          const absolute = resolve(ctx.cwd, value);
          try {
            if (statSync(absolute, { throwIfNoEntry: false })?.isFile())
              path = resolveAssetFile(ctx.cwd, absolute, config.web.dataRoots);
          } catch (error) {
            if (canStage && !["ENAMETOOLONG", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
              throw error;
          }
        }
        const asset = byHandle || exact || (path ? getAsset(ctx.cwd, path) : undefined);
        if (!viewing) {
          const display = [...handles, asset, exact].find(
            (a) => a?.dataRole === "display_only" || a?.producedBy?.tool === "geo_view",
          );
          if (display) throw new Error(display.assetId + " 是 display_only，不能用于定量工具 " + tool);
        }
        if (!canStage || !server || !contract) return;
        if (byHandle && live(byHandle.remoteRefs![server])) return;
        if (asset || path) patches.push({ value: asset?.assetId ?? path!, replace });
      });
      if (server && patches.length) {
        if (planning) return { block: true, reason: "只读规划模式暂停自动暂存，请使用已就绪的远程句柄" };
        const unique = [...new Set(patches.map((p) => p.value))];
        const staged = await stageAssets(ctx.cwd, unique, server, stageOptions(ctx));
        const handles = new Map(unique.map((value, i) => [value, staged[i].handle]));
        for (const patch of patches) patch.replace(handles.get(patch.value)!);
      }
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : String(error) };
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    const server = serverName(event.toolName);
    const startedInPlanning = planningCalls.delete(event.toolCallId);
    if (!server || event.isError || startedInPlanning || sessionPlanningReadOnly(ctx.sessionManager)) return;
    const config = settings(ctx);
    const contract = Object.hasOwn(config.transfer.servers, server) && config.transfer.servers[server];
    if (!contract || !contract.download) return;
    const adapter = new HttpTransferAdapter(contract);
    const refs = adapter.matchDownloadable(event);
    if (!refs.length) return;
    const plan = ensureTask(pi, ctx, "收集 " + event.toolName + " 产物");
    const added = [];
    let failed = false;
    for (const ref of refs) {
      try {
        const asset = await downloadArtifact(
          ctx.cwd,
          plan.taskId,
          plan.taskId,
          server,
          adapter,
          ref,
          {
            signal: ctx.signal ?? new AbortController().signal,
            onProgress() {},
          },
          {
            tool: event.toolName,
            toolCallId: event.toolCallId,
            args: event.input,
            stepId: process.env.RSPI_STEP_ID ?? plan.steps.find((s) => s.status === "running")?.id,
          },
          contract.handleTtlHours,
        );
        emit(asset);
        added.push({ type: "text" as const, text: "→ " + asset.assetId + " " + asset.localPath });
      } catch (error) {
        failed = true;
        added.push({
          type: "text" as const,
          text: ref.name + " 下载失败：" + (error instanceof Error ? error.message : String(error)),
        });
        if (ctx.signal?.aborted) break;
      }
    }
    return {
      content: [...event.content, ...added],
      structuredContent: event.structuredContent,
      isError: failed,
    };
  });
}

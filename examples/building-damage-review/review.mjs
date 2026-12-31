import { randomUUID } from "node:crypto";
import { closeSync, readFileSync } from "node:fs";
import { openAssetFd, sessionCollaborationMode } from "../../packages/core/dist/index.js";
import { registerAdvisor } from "./advisor.mjs";
import { evidenceTool as endpoint, registerGuard } from "./guard.mjs";
import registerPreflight from "./preflight.mjs";
import { checkSummary, fetchBundle, fitPlan, scenePattern, spatialInputs, verify } from "./evidence.mjs";
import { publish } from "./publish.mjs";

const object = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const weight = { type: "number", minimum: 0, maximum: 5 };
const planSchema = object({
  target_focus: { type: "string", enum: ["balanced", "destroyed", "priority"] },
  max_context_jobs: { type: "integer", minimum: 0, maximum: 100 },
  queue_weights: object({ uncertainty: weight, destroyed: weight, priority: weight }),
  reason: { type: "string", minLength: 1, maxLength: 500 },
});

function config(ctx) {
  const fd = openAssetFd(ctx.cwd, ".pi/building-review.json", []);
  try {
    const { uploadRoot } = JSON.parse(readFileSync(fd, "utf8"));
    if (uploadRoot != null && (typeof uploadRoot !== "string" || !/^\/(?!\/)/.test(uploadRoot)
        || !uploadRoot.replace(/\/+$/g, "") || uploadRoot.split("/").includes("..")
        || /[\\\x00-\x1f\x7f?#]/.test(uploadRoot))) {
      throw new Error("服务端上传目录设置无效");
    }
    return { uploadRoot };
  } finally {
    closeSync(fd);
  }
}

function result(details) {
  return { content: [{ type: "text", text: JSON.stringify(details) }], details };
}

async function request(ctx, signal, op, params) {
  if (!ctx.tools.some(t => t.name === endpoint)) {
    throw new Error("缺少 dora-review 的 review.evidence 接口。请检查连接及服务版本。");
  }
  const reply = await ctx.executeTool(endpoint, { op, params }, { signal });
  if (reply.isError) throw new Error("复核服务调用失败或被拒绝：" + op);
  const data = reply.result ?? reply;
  let value = data.structuredContent?.structuredContent ?? data.structuredContent
    ?? data.content?.find(c => c.type === "text")?.text;
  if (typeof value === "string") value = JSON.parse(value);
  if (!value || value.error || value.status === "stub") throw new Error("复核服务没有给出有效结果：" + op);
  return value;
}

export default function buildingReview(pi) {
  if (process.env.RSPI_SUBAGENT === "1") return;
  const guard = registerGuard(pi);
  const slots = new Map();
  pi.on("session_start", () => { slots.clear(); });
  pi.on("session_shutdown", () => { slots.clear(); });

  // Only guard this project's own tools. Never override other extensions or the default tool list.
  const local = {
    registerTool(tool) {
      pi.registerTool({
        ...tool,
        async execute(id, args, signal, update, ctx) {
          if (!ctx.isProjectTrusted()) throw new Error("请先确认当前建筑复核项目可信");
          if (sessionCollaborationMode(ctx.sessionManager) === "plan") {
            throw new Error("请在默认模式下执行建筑复核或救援分析");
          }
          return tool.execute(id, args, signal, update, ctx);
        },
      });
    },
    getAllTools: () => pi.getAllTools(),
    getActiveTools: () => pi.getActiveTools(),
    setActiveTools: names => pi.setActiveTools(names),
  };
  registerPreflight(local);
  registerAdvisor(local);
  const common = { executionMode: "sequential", reachesTools: () => [endpoint] };
  local.registerTool({
    ...common, name: "review_prepare", label: "建筑初判与质量检查",
    description: "Prepare a registered building scene for review. Returns quality, budget and a session handle. Use percent=100 unless specified.",
    parameters: object({
      scene_id: { type: "string", pattern: scenePattern },
      percent: { type: "integer", minimum: 1, maximum: 100 },
    }),
    async execute(_id, args, signal, _update, ctx) {
      const options = config(ctx);
      if (!ctx.tools.some(t => t.name === endpoint)) guard.missingEvidence();
      const meta = await request(ctx, signal, "prepare", args);
      checkSummary(meta, args);
      const handle = randomUUID();
      if (slots.size >= 8) {
        const oldest = slots.keys().next().value;
        slots.delete(oldest);
        guard.release(oldest);
      }
      slots.set(handle, { meta, options, session: ctx.sessionManager.getSessionId() });
      guard.prepared(handle);
      const { scene_id, count, percent, budget, quality } = meta;
      return result({ handle, scene_id, count, percent, budget, quality,
        next: "下一步直接调用 review_execute，传入本次 handle 和 plan。它会核验并归档证据，返回 spatial。组合分析也须先完成这一步，无需另搜复核工具。" });
    },
  });
  local.registerTool({
    ...common, name: "review_execute", label: "逐栋复核与证据归档",
    description: "Use immediately after review_prepare, including before downstream rescue analysis. Fetches and verifies evidence, archives it and returns spatial inputs when available. Use reportArgs if a report was requested.",
    parameters: object({ handle: { type: "string" }, plan: planSchema }),
    async execute(id, args, signal, _update, ctx) {
      const slot = slots.get(args.handle);
      if (!slot || slot.session !== ctx.sessionManager.getSessionId()) {
        throw new Error("复核编号不属于本会话或已使用，请重新准备场景");
      }
      const { meta, options } = slot;
      const plan = fitPlan(args.plan, meta.budget);
      const token = meta.token;
      const manifest = await request(ctx, signal, "execute", { token, mode: "combined", plan });
      if (manifest.token !== token) throw new Error("执行结果与复核编号不匹配");
      const data = await fetchBundle(manifest, index => request(ctx, signal, "fetch", { token, index }));
      const totals = verify(meta, plan, data);
      const spatial = spatialInputs(data.spatial, meta.scene_id, totals, options.uploadRoot);
      const receipt = await publish(pi, ctx, id, data, totals, spatial);
      slots.delete(args.handle);
      guard.release(args.handle);
      return result(receipt);
    },
  });
}

import { compact, type ContextEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configFor } from "@rspi/core";

const resolveModel = (ctx: ExtensionContext, ref: string) => {
  const s = ref.trim(), i = s.indexOf("/");
  return !s ? undefined : i > 0 ? ctx.modelRegistry.find(s.slice(0, i), s.slice(i + 1)) : ctx.modelRegistry.getAvailable().find((m) => m.id === s);
};

export default function contextExtension(pi: ExtensionAPI) {
  pi.on("context", (event, ctx) => {
    const { keep, slack } = configFor(ctx).imageBudget;
    let total = 0;
    for (const m of event.messages) if ("content" in m && Array.isArray(m.content)) for (const c of m.content) if (c.type === "image") total++;
    if (total <= keep + slack) return;
    let drop = total - keep;
    const messages = event.messages.map((m) => {
      if (!drop || !("content" in m) || !Array.isArray(m.content) || !m.content.some((c) => c.type === "image")) return m;
      const d = "details" in m ? (m.details as { viewId?: string; path?: string } | undefined) : undefined;
      const ref = [d?.viewId, d?.path].filter(Boolean).join(" "), txt = `[图像已省略${ref ? "：" + ref : ""}]`;
      return { ...m, content: m.content.map((c) => (c.type === "image" && drop > 0 ? (drop--, { type: "text", text: txt }) : c)) };
    }) as ContextEvent["messages"];
    return { messages };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const ref = configFor(ctx).roles.compaction?.trim(), model = ref ? resolveModel(ctx, ref) : undefined;
    if (!model) return;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model); if (!auth.ok) return;
      const target = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
      return { compaction: await compact(event.preparation, target, auth.apiKey, auth.headers as Record<string, string> | undefined, event.customInstructions, event.signal, undefined, undefined, auth.env) };
    } catch (e) { if (event.signal.aborted) throw e; }
  });
}

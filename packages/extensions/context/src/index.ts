import { compact, type ContextEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@rspi/core";

function resolveConfiguredModel(ctx: ExtensionContext, ref: string) {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const split = trimmed.indexOf("/");
  return split > 0
    ? ctx.modelRegistry.find(trimmed.slice(0, split), trimmed.slice(split + 1))
    : ctx.modelRegistry.getAvailable().find((candidate) => candidate.id === trimmed);
}

export default function contextExtension(pi: ExtensionAPI) {
  pi.on("context", (event, ctx) => {
    const { config } = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() });
    const { keep, slack } = config.imageBudget;
    const indexes = event.messages.flatMap((message, i) =>
      "content" in message &&
      Array.isArray(message.content) &&
      message.content.some((c) => c.type === "image")
        ? [i]
        : [],
    );
    if (indexes.length <= keep + slack) return;
    const evict = new Set(indexes.slice(0, indexes.length - keep));
    const messages = event.messages.map((message, i) => {
      if (!evict.has(i) || !("content" in message) || !Array.isArray(message.content)) return message;
      const details =
        "details" in message
          ? (message.details as { viewId?: string; path?: string } | undefined)
          : undefined;
      const ref = [details?.viewId, details?.path].filter(Boolean).join(" ");
      return {
        ...message,
        content: message.content.map((c) =>
          c.type === "image" ? { type: "text", text: "[图像已省略" + (ref ? "：" + ref : "") + "]" } : c,
        ),
      };
    }) as ContextEvent["messages"];
    return { messages };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const { config } = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() });
    const compactionRef = config.roles.compaction?.trim();
    if (!compactionRef) return;
    const model = resolveConfiguredModel(ctx, compactionRef);
    if (!model) return;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return;
      const targetModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
      const compaction = await compact(
        event.preparation,
        targetModel,
        auth.apiKey,
        auth.headers as Record<string, string> | undefined,
        event.customInstructions,
        event.signal,
        undefined,
        undefined,
        auth.env,
      );
      return { compaction };
    } catch (error) {
      if (event.signal.aborted) throw error;
      return;
    }
  });
}

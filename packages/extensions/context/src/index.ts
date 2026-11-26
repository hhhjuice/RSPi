import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@rspi/core";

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
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function approval(pi: ExtensionAPI) {
  pi.on("session_start", () => { pi.appendEntry("fixture-loaded", {}); });
  pi.registerCommand("fixture-approval", {
    description: "Request an offline test approval",
    handler: async (_args, ctx) => {
      const confirmed = await ctx.ui.confirm("Continue?", "Confirm action");
      pi.appendEntry("fixture-answered", { confirmed });
    },
  });
  pi.registerCommand("fixture-entry", {
    description: "Append a test entry",
    handler: async (value) => { pi.appendEntry("fixture-entry", { value }); },
  });
  pi.registerCommand("fixture-cancel-dialog", {
    description: "Cancel one of two open dialogs",
    handler: async (_args, ctx) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 100);
      try {
        await Promise.all([
          ctx.ui.confirm("Cancel me", "Cancel this dialog", { signal: controller.signal }),
          ctx.ui.confirm("Keep me", "Keep this dialog", { signal: new AbortController().signal }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

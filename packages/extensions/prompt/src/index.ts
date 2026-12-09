import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configFor, resolveBuiltinSystemPrompt } from "@rspi/core";

export default function promptExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    if (!event.systemPromptOptions.customPrompt?.trim()) {
      const builtin = resolveBuiltinSystemPrompt();
      if (builtin.prompt) event.systemPromptOptions.customPrompt = builtin.prompt;
      else if (builtin.error) {
        if (ctx.hasUI) ctx.ui.notify(builtin.error, "warning");
        else console.error(builtin.error);
      }
    }
    const isChild = process.env.RSPI_SUBAGENT === "1";
    const lines = [
      "Response language: " + configFor(ctx).language,
      isChild ? "Step directory: " + (process.env.RSPI_STEP_DIR ?? "") : "Role: parent session",
      ...(isChild ? [] : ["Parent workflow: inspect input imagery before calling plan_create, dispatch approved independent steps with dispatch to available subagent roles when appropriate, and deliver final findings with report_write."]),
    ];
    event.systemPromptOptions.sections.rspi_env = lines.join("\n");
  });
}

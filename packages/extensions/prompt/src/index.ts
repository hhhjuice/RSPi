import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@rspi/core";

export default function promptExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    const { config } = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() });
    event.systemPromptOptions.sections.rspi_env = [
      "Workspace: " + ctx.cwd,
      "Response language: " + config.language,
      process.env.RSPI_SUBAGENT === "1"
        ? "Step directory: " + process.env.RSPI_STEP_DIR
        : "Role: parent session",
      "Inspect source data first. State the CRS, units and evidence asset IDs. Use display_only assets for visual verification.",
    ].join("\n");
  });
}

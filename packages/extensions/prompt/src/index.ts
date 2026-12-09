import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@rspi/core";

let cachedPath: string | undefined;
let cachedPrompt: string | undefined;

function readBuiltinSystemPrompt(): { prompt?: string; error?: string } {
  const entry = process.argv[1];
  if (!entry) return { error: "无法定位内置系统提示词路径" };
  let resolvedEntry = entry;
  try {
    resolvedEntry = realpathSync(entry);
  } catch {
    // 单测或虚拟入口路径可能尚未落盘，回退原路径
  }
  const path = join(dirname(resolvedEntry), "SYSTEM.md");
  if (cachedPath === path && cachedPrompt !== undefined) {
    return { prompt: cachedPrompt };
  }
  try {
    const content = readFileSync(path, "utf8").trim();
    if (!content) return { error: `内置系统提示词为空：${path}` };
    cachedPath = path;
    cachedPrompt = content;
    return { prompt: content };
  } catch (error) {
    return {
      error: `无法读取内置系统提示词 ${path}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export default function promptExtension(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    if (!event.systemPromptOptions.customPrompt?.trim()) {
      const builtin = readBuiltinSystemPrompt();
      if (builtin.prompt) {
        event.systemPromptOptions.customPrompt = builtin.prompt;
      } else if (builtin.error) {
        if (ctx.hasUI) ctx.ui.notify(builtin.error, "warning");
        else console.error(builtin.error);
      }
    }
    const { config } = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() });
    const isSubagent = process.env.RSPI_SUBAGENT === "1";
    const lines = [
      "Response language: " + config.language,
      isSubagent ? "Step directory: " + (process.env.RSPI_STEP_DIR ?? "") : "Role: parent session",
    ];
    if (!isSubagent) {
      lines.push(
        "Parent workflow: inspect input imagery before calling plan_create, dispatch approved independent steps with dispatch to available subagent roles when appropriate, and deliver final findings with report_write.",
      );
    }
    event.systemPromptOptions.sections.rspi_env = lines.join("\n");
  });
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  confirmPermission, loadConfig, permissionFor, planningAllowsTool, sessionPlanningReadOnly,
  setSessionYolo, sessionYolo,
} from "@rspi/core";

export default function permission(pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    setSessionYolo(ctx.sessionManager, false);
  });
  pi.registerCommand("yolo", {
    description: "切换本会话的免审批模式",
    handler: async (_, ctx) => {
      if (!ctx.hasUI || process.env.RSPI_SUBAGENT === "1") return;
      const yolo = !sessionYolo(ctx.sessionManager);
      setSessionYolo(ctx.sessionManager, yolo);
      ctx.ui.notify(yolo ? "已开启免审批模式" : "已恢复权限审批", "info");
    },
  });
  pi.on("tool_call", async (event, ctx) => {
    const { config } = loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() });
    const hint = pi.getAllTools().find((tool) => tool.name === event.toolName)?.annotations;
    if (
      sessionPlanningReadOnly(ctx.sessionManager) &&
      !planningAllowsTool(ctx.cwd, event.toolName, event.input, config, hint)
    ) {
      return { block: true, reason: "只读规划模式禁止此操作 " + event.toolName };
    }
    const action = permissionFor(
      ctx.cwd,
      event.toolName,
      event.input,
      config,
      hint,
      sessionYolo(ctx.sessionManager),
    );
    if (action === "allow") return;
    const detail = JSON.stringify(event.input).slice(0, 1200);
    if (action === "ask" && (await confirmPermission(ctx, event.toolName + "\n" + detail))) return;
    return {
      block: true,
      reason:
        action === "deny"
          ? "权限规则拒绝执行 " + event.toolName
          : "未获得权限确认，请父会话审批 " + event.toolName,
    };
  });
}

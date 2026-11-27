import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  confirmPermission, loadConfig, permissionFor, planningAllowsTool, sessionPlanningReadOnly,
  setSessionYolo, sessionYolo,
} from "@rspi/core";

function persistedYolo(entries: readonly SessionEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === "rspi-permission") {
      const data = entry.data as { mode?: unknown } | undefined;
      if (data?.mode === "yolo") return true;
      if (data?.mode === "default") return false;
    }
  }
  return false;
}

export default function permission(pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    if (process.env.RSPI_SUBAGENT === "1") {
      setSessionYolo(ctx.sessionManager, false);
      return;
    }
    const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
    setSessionYolo(ctx.sessionManager, persistedYolo(entries));
  });
  pi.registerCommand("yolo", {
    description: "切换本会话的免审批模式",
    handler: async (args, ctx) => {
      if (!ctx.hasUI || process.env.RSPI_SUBAGENT === "1") return;
      const normalized = args.trim().toLowerCase();
      let yolo: boolean;
      if (normalized === "on" || normalized === "yolo" || normalized === "true" || normalized === "1") {
        yolo = true;
      } else if (normalized === "off" || normalized === "default" || normalized === "false" || normalized === "0") {
        yolo = false;
      } else if (!normalized) {
        yolo = !sessionYolo(ctx.sessionManager);
      } else {
        ctx.ui.notify("无效的权限模式参数，请使用 default 或 yolo", "warning");
        return;
      }
      const changed = sessionYolo(ctx.sessionManager) !== yolo;
      setSessionYolo(ctx.sessionManager, yolo);
      if (changed || !normalized) {
        pi.appendEntry("rspi-permission", { mode: yolo ? "yolo" : "default" });
        ctx.ui.notify(yolo ? "已开启 YOLO 免审批模式" : "已恢复默认权限审批", "info");
      }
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

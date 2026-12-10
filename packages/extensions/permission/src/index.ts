import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configFor, confirmPermission, findLastCustomEntry, permissionFor, planningAllowsTool, sessionPlanningReadOnly, sessionYolo, setSessionYolo } from "@rspi/core";

const YOLO_MODES = new Map<string, boolean>([
  ["on", true], ["yolo", true], ["true", true], ["1", true],
  ["off", false], ["default", false], ["false", false], ["0", false],
]);

export default function permission(pi: ExtensionAPI) {
  pi.on("session_start", (_, ctx) => {
    if (process.env.RSPI_SUBAGENT === "1") return setSessionYolo(ctx.sessionManager, false);
    const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
    setSessionYolo(ctx.sessionManager, findLastCustomEntry<{ mode?: unknown }>(entries, "rspi-permission", (d) => d?.mode === "yolo" || d?.mode === "default")?.data.mode === "yolo");
  });

  pi.registerCommand("yolo", { description: "切换本会话的免审批模式", handler: async (args, ctx) => {
    if (!ctx.hasUI || process.env.RSPI_SUBAGENT === "1") return;
    const norm = args.trim().toLowerCase(), yolo = !norm ? !sessionYolo(ctx.sessionManager) : YOLO_MODES.get(norm);
    if (yolo === undefined) return void ctx.ui.notify("无效的权限模式参数，请使用 default 或 yolo", "warning");
    const changed = sessionYolo(ctx.sessionManager) !== yolo;
    setSessionYolo(ctx.sessionManager, yolo);
    if (changed || !norm) { pi.appendEntry("rspi-permission", { mode: yolo ? "yolo" : "default" }); ctx.ui.notify(yolo ? "已开启 YOLO 免审批模式" : "已恢复默认权限审批", "info"); }
  } });

  pi.on("tool_call", async (event, ctx) => {
    const config = configFor(ctx), hint = pi.getAllTools().find((t) => t.name === event.toolName)?.annotations;
    if (sessionPlanningReadOnly(ctx.sessionManager) && !planningAllowsTool(ctx.cwd, event.toolName, event.input, config, hint))
      return { block: true, reason: "只读规划模式禁止此操作 " + event.toolName };
    const action = permissionFor(ctx.cwd, event.toolName, event.input, config, hint, sessionYolo(ctx.sessionManager));
    if (action === "allow") return;
    if (action === "ask" && (await confirmPermission(ctx, event.toolName + "\n" + JSON.stringify(event.input).slice(0, 1200)))) return;
    return { block: true, reason: (action === "deny" ? "权限规则拒绝执行 " : "未获得权限确认，请父会话审批 ") + event.toolName };
  });
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** 仅在 doctor 创建的临时 RPC 会话中显式加载。 */
export default function doctorProbe(pi: ExtensionAPI): void {
  pi.registerCommand("rspi-doctor-probe", {
    description: "核对 RPC 自定义条目和 UI 通知",
    handler: async (_args, ctx) => {
      pi.appendEntry("rspi-task", { taskId: "doctor", status: "running" });
      ctx.ui.notify("rspi-doctor-probe", "info");
    },
  });
}

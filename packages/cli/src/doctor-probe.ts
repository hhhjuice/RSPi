import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function doctorProbe(pi: ExtensionAPI): void {
  pi.registerCommand("rspi-doctor-probe", {
    description: "核对 RPC 自定义条目和 UI 通知",
    handler: async (_args, ctx) => { pi.appendEntry("rspi-task", { taskId: "doctor", status: "running" }); ctx.ui.notify("rspi-doctor-probe", "info"); },
  });
}

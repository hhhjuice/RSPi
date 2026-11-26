import { Cpu, Gauge, Plug, Radio } from "lucide-react";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

function statusLabel(status?: string): string {
  switch (status) {
    case "running":
      return "运行中";
    case "idle":
      return "空闲";
    case "reclaimed":
      return "已休眠";
    default:
      return "就绪";
  }
}

export function StatusBar() {
  const sessionState = useSessionStore((s) => s.sessionState);
  const connectionStatus = useSessionStore((s) => s.connectionStatus);
  const mcpSummary = useSessionStore((s) => s.mcpSummary);
  const statuses = useUiRequestStore((s) => s.statuses);

  const modelLabel = sessionState?.model
    ? `${sessionState.model.provider}/${sessionState.model.modelId}`
    : "未选择模型";

  const ctx = sessionState?.contextUsage;
  const ctxLabel =
    ctx && ctx.percent !== null
      ? `${ctx.percent.toFixed(1)}% (${formatNumber(ctx.tokens ?? 0)}/${formatNumber(ctx.contextWindow)})`
      : "—";

  const tokens = sessionState?.usage?.tokens;
  const tokenLabel = tokens ? formatNumber(tokens.total) : "0";

  const mcpLabel = mcpSummary ? `MCP ${mcpSummary.online}/${mcpSummary.total}` : "MCP —";
  const extraStatuses = Object.entries(statuses);

  return (
    <footer
      role="contentinfo"
      className="flex h-7 shrink-0 items-center justify-between gap-4 border-t border-border bg-surface px-3 text-[11px] text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-3 overflow-hidden">
        <span className="inline-flex items-center gap-1 font-mono text-foreground truncate">
          <Cpu className="h-3 w-3 shrink-0 text-primary" />
          {modelLabel}
        </span>
        <span className="text-border">|</span>
        <span className="inline-flex items-center gap-1 font-mono tabular-nums whitespace-nowrap">
          <Gauge className="h-3 w-3 shrink-0" />
          上下文 {ctxLabel}
        </span>
        <span className="text-border">|</span>
        <span className="font-mono tabular-nums whitespace-nowrap">
          累计 Token {tokenLabel}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        {extraStatuses.map(([key, text]) => (
          <span key={key} className="truncate font-mono text-[10px] text-foreground">
            {text}
          </span>
        ))}
        <span className="inline-flex items-center gap-1 font-mono whitespace-nowrap">
          <Plug className="h-3 w-3 shrink-0" />
          {mcpLabel}
        </span>
        <span className="text-border">|</span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <Radio className="h-3 w-3 shrink-0 text-primary" />
          {statusLabel(sessionState?.status)} · {connectionStatus}
        </span>
      </div>
    </footer>
  );
}

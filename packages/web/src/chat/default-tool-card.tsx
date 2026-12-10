import { memo, useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle, Check, ChevronRight, Loader2 } from "@/components/icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { ToolCallState } from "@/stores/chat-store";

export interface ToolCardProps { toolCall: ToolCallState; }

const TOOL_NAMES: Record<string, string> = {
  geo_inspect: "勘查影像元数据", geo_view: "生成影像视图", geo_band_stats: "波段统计", geo_index: "计算遥感指数",
  geo_coords: "坐标转换", geo_vector_measure: "矢量几何量算", geo_vector_relate: "空间关系分析", geo_vector_io: "矢量读写",
  asset_list: "查询项目资产", asset_info: "查看资产详情", asset_annotate: "标注资产属性",
  plan_create: "制定分析计划", plan_update: "更新计划进度", plan_ready: "检查就绪步骤",
  dispatch: "并行执行子任务", report_write: "生成分析报告",
  memory_view: "查看项目记忆", memory_write: "保存项目记忆", memory_search: "检索历史记录",
  bash: "执行本地命令", powershell: "执行 PowerShell", read: "读取文件", write: "写入文件", edit: "编辑文件",
  ls: "查看目录", find: "查找文件", grep: "检索内容", tool_search: "检索分析算法", codemode: "代码执行模式",
  list_mcp_resources: "列出服务资源", list_mcp_resource_templates: "列出资源模板", read_mcp_resource: "读取服务资源",
};
const STATUS_LABELS: Record<ToolCallState["status"], string> = { streaming_args: "准备中", running: "执行中", error: "失败", done: "完成", interrupted: "已中断" };

export function toolDisplayName(name: string): string {
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name];
  if (name.startsWith("mcp__")) {
    const parts = name.slice(5).split("__");
    return `扩展算法 · ${(parts.slice(1).join(" · ") || parts[0]).replace(/[_-]+/g, " ")}`;
  }
  return name;
}

function summarizeArgs(tc: ToolCallState): string {
  const entries = Object.entries(tc.args);
  if (!entries.length) return tc.argsText ? tc.argsText.slice(0, 60) : "";
  const val = tc.args.command ?? tc.args.path ?? tc.args.asset ?? tc.args.assetId ?? tc.args.goal ?? tc.args.query ?? entries[0][1];
  const text = typeof val === "string" ? val : JSON.stringify(val);
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function extractResultParts(payload: unknown): { texts: string[]; images: Array<{ data: string; mimeType: string }>; rawJson: string | null } {
  if (payload == null) return { texts: [], images: [], rawJson: null };
  if (typeof payload === "string") return { texts: [payload], images: [], rawJson: null };
  if (typeof payload === "object" && !Array.isArray(payload) && Array.isArray((payload as { content?: unknown }).content)) {
    const texts: string[] = [], images: Array<{ data: string; mimeType: string }> = [];
    for (const x of (payload as { content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> }).content) {
      if (x?.type === "text" && typeof x.text === "string") texts.push(x.text);
      else if (x?.type === "image" && typeof x.data === "string" && typeof x.mimeType === "string") images.push({ data: x.data, mimeType: x.mimeType });
    }
    if (texts.length || images.length) return { texts, images, rawJson: null };
  }
  return { texts: [], images: [], rawJson: JSON.stringify(payload, null, 2) };
}

export function CollapsibleStepRow({
  open, onOpenChange, trigger, contentClassName, children,
}: { open: boolean; onOpenChange: (open: boolean) => void; trigger: ReactNode; contentClassName?: string; children: ReactNode }) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="space-y-1">
      <CollapsibleTrigger asChild>
        <button type="button" className="group -mx-2 flex min-h-7 w-[calc(100%+16px)] items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors hover:bg-fill cursor-pointer">
          {trigger}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className={contentClassName}>{children}</CollapsibleContent>
    </Collapsible>
  );
}

const ToolOutput = memo(function ToolOutput({ toolCall }: ToolCardProps) {
  const interrupted = toolCall.status === "interrupted";
  const partial = extractResultParts(toolCall.partialResult);
  const final = extractResultParts(toolCall.result);
  const argsStr = Object.keys(toolCall.args).length ? JSON.stringify(toolCall.args, null, 2) : (toolCall.argsText || "{}");
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <div className="text-[13px] font-medium text-muted-foreground">输入参数</div>
        <pre className="max-h-56 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground">{argsStr}</pre>
      </div>
      {(partial.texts.length > 0 || partial.rawJson) && (toolCall.status === "running" || interrupted) && (
        <div className="space-y-1">
          <div className={cn("text-[13px] font-medium", interrupted ? "text-muted-foreground" : "text-primary")}>{interrupted ? "中断前的部分输出" : "实时输出"}</div>
          <pre className="max-h-48 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground whitespace-pre-wrap">{partial.texts.join("\n") || partial.rawJson}</pre>
        </div>
      )}
      {(final.texts.length > 0 || final.images.length > 0 || final.rawJson) && (
        <div className="space-y-1">
          <div className="flex items-center gap-1 text-[13px] font-medium text-muted-foreground">
            {toolCall.status === "error" && <AlertCircle className="scale-90 text-destructive" />}
            <span>{toolCall.status === "error" ? "错误说明" : "返回结果"}</span>
          </div>
          {(final.texts.length > 0 || final.rawJson) && (
            <pre className="max-h-64 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground whitespace-pre-wrap break-words">{final.texts.join("\n") || final.rawJson}</pre>
          )}
          {final.images.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {final.images.map((img, i) => (
                <img key={`${toolCall.id}-img-${i}`} src={`data:${img.mimeType};base64,${img.data}`} alt={`结果预览 ${i + 1}`} className="max-h-48 rounded-xl object-contain" />
              ))}
            </div>
          )}
        </div>
      )}
      {interrupted && !final.texts.length && !final.images.length && !final.rawJson && (
        <div className="text-[13px] text-muted-foreground">该步骤未完成，对话已中断</div>
      )}
    </div>
  );
});

export function DefaultToolCard({ toolCall, preview }: ToolCardProps & { preview?: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [showTech, setShowTech] = useState(false);
  const expanded = open ?? Boolean(preview);
  const summary = summarizeArgs(toolCall);
  const icon = toolCall.status === "error" ? <AlertCircle className="scale-90 text-destructive" />
    : toolCall.status === "done" ? <Check className="scale-90 text-success" />
    : toolCall.status === "interrupted" ? <AlertTriangle className="scale-90 text-muted-foreground" />
    : <Loader2 className="scale-90 animate-spin text-primary" />;

  return (
    <CollapsibleStepRow open={expanded} onOpenChange={setOpen} contentClassName="ml-3 space-y-2 border-l border-border py-1 pl-3"
      trigger={<>
        {icon}
        <span className="shrink-0 font-medium text-foreground">{toolDisplayName(toolCall.name)}</span>
        {summary && <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>}
        <span className="sr-only">{STATUS_LABELS[toolCall.status]}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {toolCall.durationMs !== undefined ? (
            <span className="tabular-nums text-muted-foreground">
              {toolCall.durationMs >= 1000 ? `${(toolCall.durationMs / 1000).toFixed(1)}s` : `${toolCall.durationMs}ms`}
            </span>
          ) : toolCall.status === "interrupted" && (
            <span aria-hidden="true" className="text-muted-foreground">已中断</span>
          )}
          <ChevronRight className={cn("scale-90 text-muted-foreground transition-transform duration-150", expanded ? "rotate-90" : "reveal")} />
        </span>
      </>}
    >
      {expanded && (
        <>
          {preview}
          {preview && toolCall.status !== "error" ? (
            <div className="space-y-2">
              <button type="button" onClick={() => setShowTech((v) => !v)} className="text-[13px] text-muted-foreground transition-colors hover:text-foreground cursor-pointer">
                {showTech ? "收起详情" : "查看详情"}
              </button>
              {showTech && <ToolOutput toolCall={toolCall} />}
            </div>
          ) : <ToolOutput toolCall={toolCall} />}
        </>
      )}
    </CollapsibleStepRow>
  );
}

import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Loader2,
  Wrench,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { ToolCallState } from "@/stores/chat-store";

export interface ToolCardProps {
  toolCall: ToolCallState;
  onOpenAsset?: (assetId: string) => void;
}

interface ContentBlock {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

const FRIENDLY_TOOL_NAMES: Record<string, string> = {
  geo_inspect: "勘查影像元数据",
  geo_view: "生成影像视图",
  geo_stats: "统计影像指标",
  geo_index: "计算遥感指数",
  geo_transform: "坐标转换",
  geo_vector_measure: "矢量几何量算",
  geo_vector_relation: "空间关系分析",
  asset_list: "查询项目资产",
  asset_stage: "同步分析数据",
  asset_register: "登记影像资产",
  plan_create: "制定分析计划",
  plan_update: "更新计划进度",
  plan_ready: "检查就绪步骤",
  dispatch: "并行执行子任务",
  report_write: "生成分析报告",
  memory_save: "保存项目记忆",
  memory_search: "检索历史记录",
  bash: "执行本地命令",
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  ls: "查看目录",
  find: "查找文件",
  grep: "检索内容",
  tool_search: "检索分析算法",
  read_mcp_resource: "读取服务资源",
};

export function toolDisplayName(name: string): string {
  if (Object.hasOwn(FRIENDLY_TOOL_NAMES, name)) return FRIENDLY_TOOL_NAMES[name];
  if (name.startsWith("mcp__")) {
    const parts = name.slice(5).split("__");
    const action = parts.slice(1).join(" · ") || parts[0];
    return `扩展算法 · ${action.replace(/[_-]+/g, " ")}`;
  }
  return name;
}

function summarizeArgs(toolCall: ToolCallState): string {
  const entries = Object.entries(toolCall.args);
  if (entries.length === 0) {
    return toolCall.argsText ? toolCall.argsText.slice(0, 60) : "";
  }
  const preferred =
    toolCall.args.command ??
    toolCall.args.path ??
    toolCall.args.asset ??
    toolCall.args.assetId ??
    toolCall.args.goal ??
    toolCall.args.query ??
    entries[0][1];
  const text = typeof preferred === "string" ? preferred : JSON.stringify(preferred);
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function extractResultParts(payload: unknown): {
  texts: string[];
  images: Array<{ data: string; mimeType: string }>;
  rawJson: string | null;
} {
  if (payload === undefined || payload === null) {
    return { texts: [], images: [], rawJson: null };
  }
  if (typeof payload === "string") {
    return { texts: [payload], images: [], rawJson: null };
  }
  if (typeof payload === "object" && !Array.isArray(payload) && "content" in payload) {
    const content = (payload as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      const images: Array<{ data: string; mimeType: string }> = [];
      for (const item of content as ContentBlock[]) {
        if (item?.type === "text" && typeof item.text === "string") {
          texts.push(item.text);
        } else if (
          item?.type === "image" &&
          typeof item.data === "string" &&
          typeof item.mimeType === "string"
        ) {
          images.push({ data: item.data, mimeType: item.mimeType });
        }
      }
      if (texts.length > 0 || images.length > 0) {
        return { texts, images, rawJson: null };
      }
    }
  }
  return { texts: [], images: [], rawJson: JSON.stringify(payload, null, 2) };
}

function StatusIndicator({ status }: { status: ToolCallState["status"] }) {
  switch (status) {
    case "streaming_args":
      return (
        <Badge variant="secondary" className="gap-1">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          准备中
        </Badge>
      );
    case "running":
      return (
        <Badge variant="warning" className="gap-1">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          执行中
        </Badge>
      );
    case "error":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertCircle className="h-2.5 w-2.5" />
          失败
        </Badge>
      );
    case "done":
      return (
        <Badge variant="success" className="gap-1">
          <CheckCircle2 className="h-2.5 w-2.5" />
          完成
        </Badge>
      );
  }
}

export function DefaultToolCard({ toolCall, preview }: ToolCardProps & { preview?: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [showTech, setShowTech] = useState(false);
  const expanded = open ?? Boolean(preview);
  const summary = summarizeArgs(toolCall);
  const displayName = toolDisplayName(toolCall.name);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setOpen}
      className={cn(
        "overflow-hidden rounded-2xl border bg-background/60 text-xs transition-colors",
        toolCall.status === "error" ? "border-red-200/90 bg-red-50/40" : "border-border",
      )}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-black/[0.03] cursor-pointer"
        >
          <ChevronRight
            className={cn(
              "h-3.5 w-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
          <Wrench className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          <span className="font-medium text-[12.5px] text-foreground">
            {displayName}
          </span>
          {summary && (
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-subtle-foreground">
              {summary}
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {toolCall.durationMs !== undefined && (
              <span className="tabular-nums text-[11px] text-subtle-foreground">
                {toolCall.durationMs >= 1000
                  ? `${(toolCall.durationMs / 1000).toFixed(1)}s`
                  : `${toolCall.durationMs}ms`}
              </span>
            )}
            <StatusIndicator status={toolCall.status} />
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-3 border-t border-border/80 bg-surface px-3.5 py-3">
        {preview}
        {preview && toolCall.status !== "error" ? (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => setShowTech((v) => !v)}
              className="text-[11px] text-subtle-foreground transition-colors hover:text-foreground cursor-pointer"
            >
              {showTech ? "收起详情" : "查看详情"}
            </button>
            {showTech && (
              <div className="mt-2 space-y-2.5">
                <ToolOutput toolCall={toolCall} />
              </div>
            )}
          </div>
        ) : (
          <ToolOutput toolCall={toolCall} />
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolOutput({ toolCall }: ToolCardProps) {
  const partialParts = extractResultParts(toolCall.partialResult);
  const finalParts = extractResultParts(toolCall.result);
  const formattedArgs =
    Object.keys(toolCall.args).length > 0
      ? JSON.stringify(toolCall.args, null, 2)
      : toolCall.argsText || "{}";

  return (
    <>
      <div>
        <div className="mb-1 text-[11px] font-medium text-subtle-foreground">输入参数</div>
        <pre className="max-h-48 overflow-auto rounded-xl border border-border bg-[#f6f7f9] p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground">
          {formattedArgs}
        </pre>
      </div>

      {(partialParts.texts.length > 0 || partialParts.rawJson) && toolCall.status === "running" && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-amber-700">实时输出</div>
          <pre className="max-h-40 overflow-auto rounded-xl border border-amber-200/80 bg-amber-50/50 p-2.5 font-mono text-[11.5px] leading-relaxed text-foreground whitespace-pre-wrap">
            {partialParts.texts.join("\n") || partialParts.rawJson}
          </pre>
        </div>
      )}

      {(finalParts.texts.length > 0 || finalParts.images.length > 0 || finalParts.rawJson) && (
        <div>
          <div className="mb-1 text-[11px] font-medium text-subtle-foreground">
            {toolCall.status === "error" ? "错误说明" : "返回结果"}
          </div>
          {(finalParts.texts.length > 0 || finalParts.rawJson) && (
            <pre
              className={cn(
                "max-h-60 overflow-auto rounded-xl border p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words",
                toolCall.status === "error"
                  ? "border-red-200 bg-red-50/60 text-red-900"
                  : "border-border bg-[#f6f7f9] text-foreground",
              )}
            >
              {finalParts.texts.join("\n") || finalParts.rawJson}
            </pre>
          )}
          {finalParts.images.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {finalParts.images.map((img, index) => (
                <img
                  key={`${toolCall.id}-img-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`结果预览 ${index + 1}`}
                  className="max-h-48 rounded-xl border border-border object-contain"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

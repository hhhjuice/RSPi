import { useState, type ReactNode } from "react";
import { AlertCircle, Check, ChevronRight, Loader2 } from "@/components/icons";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { ToolCallState } from "@/stores/chat-store";

export interface ToolCardProps {
  toolCall: ToolCallState;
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

const STATUS_LABELS: Record<ToolCallState["status"], string> = {
  streaming_args: "准备中",
  running: "执行中",
  error: "失败",
  done: "完成",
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

function StatusIcon({ status }: { status: ToolCallState["status"] }) {
  switch (status) {
    case "streaming_args":
    case "running":
      return <Loader2 className="scale-90 animate-spin text-primary" />;
    case "error":
      return <AlertCircle className="scale-90 text-destructive" />;
    case "done":
      return <Check className="scale-90 text-muted-foreground" />;
  }
}

export function DefaultToolCard({ toolCall, preview }: ToolCardProps & { preview?: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [showTech, setShowTech] = useState(false);
  const expanded = open ?? Boolean(preview);
  const summary = summarizeArgs(toolCall);
  const displayName = toolDisplayName(toolCall.name);

  return (
    <Collapsible open={expanded} onOpenChange={setOpen} className="space-y-1">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group -mx-2 flex min-h-7 w-[calc(100%+16px)] items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors hover:bg-fill cursor-pointer"
        >
          <StatusIcon status={toolCall.status} />
          <span className="shrink-0 font-medium text-foreground">{displayName}</span>
          {summary && <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>}
          <span className="sr-only">{STATUS_LABELS[toolCall.status]}</span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {toolCall.durationMs !== undefined && (
              <span className="tabular-nums text-muted-foreground">
                {toolCall.durationMs >= 1000
                  ? `${(toolCall.durationMs / 1000).toFixed(1)}s`
                  : `${toolCall.durationMs}ms`}
              </span>
            )}
            <ChevronRight
              className={cn(
                "scale-90 text-muted-foreground transition-transform duration-150",
                expanded ? "rotate-90" : "reveal",
              )}
            />
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent className="ml-3 space-y-2 border-l border-border py-1 pl-3">
        {preview}
        {preview && toolCall.status !== "error" ? (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowTech((v) => !v)}
              className="text-[13px] text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
            >
              {showTech ? "收起详情" : "查看详情"}
            </button>
            {showTech && <ToolOutput toolCall={toolCall} />}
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
    <div className="space-y-2">
      <div className="space-y-1">
        <div className="text-[13px] font-medium text-muted-foreground">输入参数</div>
        <pre className="max-h-56 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground">
          {formattedArgs}
        </pre>
      </div>

      {(partialParts.texts.length > 0 || partialParts.rawJson) && toolCall.status === "running" && (
        <div className="space-y-1">
          <div className="text-[13px] font-medium text-primary">实时输出</div>
          <pre className="max-h-48 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground whitespace-pre-wrap">
            {partialParts.texts.join("\n") || partialParts.rawJson}
          </pre>
        </div>
      )}

      {(finalParts.texts.length > 0 || finalParts.images.length > 0 || finalParts.rawJson) && (
        <div className="space-y-1">
          <div className="flex items-center gap-1 text-[13px] font-medium text-muted-foreground">
            {toolCall.status === "error" && <AlertCircle className="scale-90 text-destructive" />}
            <span>{toolCall.status === "error" ? "错误说明" : "返回结果"}</span>
          </div>
          {(finalParts.texts.length > 0 || finalParts.rawJson) && (
            <pre className="max-h-64 overflow-auto rounded-xl border border-border bg-surface-solid px-3 py-2 font-mono text-[13px] leading-[1.55] text-foreground whitespace-pre-wrap break-words">
              {finalParts.texts.join("\n") || finalParts.rawJson}
            </pre>
          )}
          {finalParts.images.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {finalParts.images.map((img, index) => (
                <img
                  key={`${toolCall.id}-img-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`结果预览 ${index + 1}`}
                  className="max-h-48 rounded-xl object-contain"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

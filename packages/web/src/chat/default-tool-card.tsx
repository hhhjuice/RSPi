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

function summarizeArgs(toolCall: ToolCallState): string {
  const entries = Object.entries(toolCall.args);
  if (entries.length === 0) {
    return toolCall.argsText ? toolCall.argsText.slice(0, 60) : "";
  }
  const preferred =
    toolCall.args.command ??
    toolCall.args.path ??
    toolCall.args.asset ??
    toolCall.args.query ??
    entries[0][1];
  const text = typeof preferred === "string" ? preferred : JSON.stringify(preferred);
  return text.length > 68 ? `${text.slice(0, 68)}…` : text;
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
          <Loader2 className="h-3 w-3 animate-spin" />
          准备参数
        </Badge>
      );
    case "running":
      return (
        <Badge variant="warning" className="gap-1">
          <Loader2 className="h-3 w-3 animate-spin" />
          执行中
        </Badge>
      );
    case "error":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertCircle className="h-3 w-3" />
          失败
        </Badge>
      );
    case "done":
      return (
        <Badge variant="success" className="gap-1">
          <CheckCircle2 className="h-3 w-3" />
          完成
        </Badge>
      );
  }
}

export function DefaultToolCard({ toolCall, preview }: ToolCardProps & { preview?: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? Boolean(preview);
  const summary = summarizeArgs(toolCall);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setOpen}
      className={cn(
        "rounded-md border bg-surface-subtle text-xs transition-colors",
        toolCall.status === "error" ? "border-red-200 bg-red-50/40" : "border-border",
      )}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-2.5 py-2 text-left hover:bg-muted/60 cursor-pointer"
        >
          <ChevronRight
            className={cn(
              "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
          <Wrench className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="font-mono text-[11px] font-semibold text-foreground">
            {toolCall.name}
          </span>
          {summary && (
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
              {summary}
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {toolCall.durationMs !== undefined && (
              <span className="font-mono text-[11px] text-muted-foreground">
                {toolCall.durationMs}ms
              </span>
            )}
            <StatusIndicator status={toolCall.status} />
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent className="border-t border-border px-3 py-2.5 space-y-2.5 bg-surface">
        {preview}
        {(!preview || toolCall.status === "error") && <ToolOutput toolCall={toolCall} />}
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

  return <>
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        调用参数
      </div>
      <pre className="max-h-48 overflow-auto rounded bg-slate-950/95 p-2 font-mono text-[11px] leading-relaxed text-slate-100">
        {formattedArgs}
      </pre>
    </div>

    {(partialParts.texts.length > 0 || partialParts.rawJson) && toolCall.status === "running" && (
      <div>
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
          实时输出
        </div>
        <pre className="max-h-40 overflow-auto rounded border border-amber-200 bg-amber-50/60 p-2 font-mono text-[11px] leading-relaxed text-slate-800 whitespace-pre-wrap">
          {partialParts.texts.join("\n") || partialParts.rawJson}
        </pre>
      </div>
    )}

    {(finalParts.texts.length > 0 || finalParts.images.length > 0 || finalParts.rawJson) && (
      <div>
        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
          {toolCall.status === "error" ? "错误输出" : "执行结果"}
        </div>
        {(finalParts.texts.length > 0 || finalParts.rawJson) && (
          <pre
            className={cn(
              "max-h-60 overflow-auto rounded border p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words",
              toolCall.status === "error"
                ? "border-red-200 bg-red-50/60 text-red-900"
                : "border-border bg-surface-subtle text-slate-800",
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
                alt={`${toolCall.name} 输出图像 ${index + 1}`}
                className="max-h-48 rounded border border-border object-contain"
              />
            ))}
          </div>
        )}
      </div>
    )}
  </>;
}

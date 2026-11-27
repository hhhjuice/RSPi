import {
  AlertTriangle,
  ArrowDown,
  Bot,
  Brain,
  ChevronRight,
  Info,
  Loader2,
  User,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { MarkdownView } from "@/components/markdown";
import { cn } from "@/lib/utils";
import {
  type AssistantChatItem,
  type ChatItem,
  type SystemNoticeItem,
  type ToolCallState,
  useChatStore,
} from "@/stores/chat-store";
import { ToolCardHost } from "./tool-registry";

export interface MessageListProps {
  children?: ReactNode;
  onOpenAsset?: (assetId: string) => void;
}

function ThinkingBlock({ thinking, redacted }: { thinking: string; redacted?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-md border border-slate-200 bg-slate-50/80 text-xs"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-muted-foreground hover:text-foreground cursor-pointer"
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")}
          />
          <Brain className="h-3.5 w-3.5 text-slate-500" />
          <span className="font-medium">
            {redacted ? "思考过程（已摘要隐藏）" : "思考过程"}
          </span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-slate-200 px-3 py-2 text-[11px] leading-relaxed text-slate-600 whitespace-pre-wrap">
        {thinking || "（无可见思考内容）"}
      </CollapsibleContent>
    </Collapsible>
  );
}

function AssistantMessageView({
  item,
  toolCalls,
  onOpenAsset,
}: {
  item: AssistantChatItem;
  toolCalls: Record<string, ToolCallState>;
  onOpenAsset?: (assetId: string) => void;
}) {
  return (
    <article className="flex gap-2.5">
      <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-primary/20 bg-primary/10 text-primary">
        <Bot className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground">RSPi Agent</span>
          {item.model && <span className="font-mono text-[10px]">{item.model}</span>}
          {item.isStreaming && (
            <span className="inline-flex items-center gap-1 text-primary">
              <Loader2 className="h-3 w-3 animate-spin" />
              生成中
            </span>
          )}
          {item.stopReason === "aborted" && <Badge variant="warning">已中止</Badge>}
          {item.stopReason === "error" && <Badge variant="destructive">错误</Badge>}
        </div>

        <div className="space-y-2">
          {item.blocks.map((block, index) => {
            if (block.type === "thinking") {
              return (
                <ThinkingBlock
                  key={`${item.id}-think-${index}`}
                  thinking={block.thinking}
                  redacted={block.redacted}
                />
              );
            }
            if (block.type === "toolCall") {
              const call = toolCalls[block.toolCallId];
              if (!call) return null;
              return (
                <ToolCardHost
                  key={`${item.id}-tc-${call.id}`}
                  toolCall={call}
                  onOpenAsset={onOpenAsset}
                />
              );
            }
            return (
              <div
                key={`${item.id}-text-${index}`}
                className="rounded-lg border border-border bg-surface px-3.5 py-2.5 text-[13px] leading-relaxed text-foreground break-words shadow-2xs"
              >
                <MarkdownView text={block.text} />
                {item.isStreaming && index === item.blocks.length - 1 && (
                  <span
                    aria-hidden="true"
                    className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-primary align-middle"
                  />
                )}
              </div>
            );
          })}

          {item.blocks.length === 0 && item.isStreaming && (
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              正在思考...
            </div>
          )}

          {item.errorMessage && (
            <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{item.errorMessage}</span>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

function NoticeView({ item }: { item: SystemNoticeItem }) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-md border px-3 py-2 text-xs",
        item.tone === "error"
          ? "border-red-200 bg-red-50/70 text-red-800"
          : item.tone === "warning"
            ? "border-amber-200 bg-amber-50/70 text-amber-900"
            : "border-slate-200 bg-slate-50 text-slate-700",
      )}
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium">{item.title}</div>
        {item.text && (
          <div className="whitespace-pre-wrap break-words text-[11px] opacity-90">
            {item.text}
          </div>
        )}
      </div>
    </div>
  );
}

function ChatItemView({
  item,
  toolCalls,
  onOpenAsset,
}: {
  item: ChatItem;
  toolCalls: Record<string, ToolCallState>;
  onOpenAsset?: (assetId: string) => void;
}) {
  if (item.kind === "user") {
    return (
      <article className="flex justify-end gap-2.5">
        <div className="max-w-[82%] space-y-1.5">
          <div className="rounded-lg bg-primary px-3.5 py-2.5 text-[13px] leading-relaxed text-primary-foreground whitespace-pre-wrap break-words shadow-2xs">
            {item.text}
          </div>
          {item.images.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.images.map((img, index) => (
                <img
                  key={`${item.id}-uimg-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`附件图像 ${index + 1}`}
                  className="max-h-36 rounded border border-border object-contain"
                />
              ))}
            </div>
          )}
        </div>
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-secondary-foreground">
          <User className="h-3.5 w-3.5" />
        </div>
      </article>
    );
  }
  if (item.kind === "assistant") {
    return <AssistantMessageView item={item} toolCalls={toolCalls} onOpenAsset={onOpenAsset} />;
  }
  return <NoticeView item={item} />;
}

export function MessageList({ children, onOpenAsset }: MessageListProps) {
  const items = useChatStore((s) => s.items);
  const toolCalls = useChatStore((s) => s.toolCalls);
  const isCompacting = useChatStore((s) => s.isCompacting);
  const retryNotice = useChatStore((s) => s.retryNotice);

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distance < 80);
  };

  useEffect(() => {
    if (!isNearBottom) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items, toolCalls, isCompacting, retryNotice, children, isNearBottom]);

  const scrollToBottom = () => {
    const el = scrollerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      setIsNearBottom(true);
    }
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-4 py-4"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {items.length === 0 && !children && (
            <div className="my-12 rounded-lg border border-dashed border-border bg-surface/60 px-6 py-8 text-center">
              <div className="text-sm font-medium text-foreground">开始新的遥感分析对话</div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                输入自然语言指令（如勘查影像元数据、检查目录或制定分析计划），运行中支持随时插话、排队与中止。
              </p>
            </div>
          )}

          {items.map((item) => (
            <ChatItemView
              key={item.id}
              item={item}
              toolCalls={toolCalls}
              onOpenAsset={onOpenAsset}
            />
          ))}

          {isCompacting && (
            <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              正在压缩会话上下文...
            </div>
          )}

          {retryNotice && (
            <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{retryNotice}</span>
            </div>
          )}

          {children}
        </div>
      </div>

      {!isNearBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            variant="outline"
            size="xs"
            onClick={scrollToBottom}
            className="pointer-events-auto shadow-md"
          >
            <ArrowDown className="h-3 w-3" />
            回到底部
          </Button>
        </div>
      )}
    </div>
  );
}

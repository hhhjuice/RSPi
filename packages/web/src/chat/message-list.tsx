import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  Check,
  ChevronRight,
  Copy,
  Earth,
  Info,
  Loader2,
} from "@/components/icons";
import { MarkdownView } from "@/components/markdown";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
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
  readOnly?: boolean;
}

function normalizeThinking(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .trim();
}

function summarizeThinking(normalized: string): string {
  const firstLine = normalized.split("\n").find((line) => line.trim().length > 0) ?? "";
  return firstLine.replace(/\s+/g, " ").trim();
}

function ThinkingBlock({
  thinking,
  isStreaming = false,
}: {
  thinking: string;
  redacted?: boolean;
  isStreaming?: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const prevStreamingRef = useRef(isStreaming);
  const previewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming) {
      setUserOpen(null);
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming]);

  const open = userOpen ?? isStreaming;
  const normalized = normalizeThinking(thinking);
  const summary = summarizeThinking(normalized);

  useEffect(() => {
    if (!isStreaming || !open) return;
    const el = previewRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [isStreaming, open, normalized]);

  return (
    <Collapsible open={open} onOpenChange={setUserOpen} className="space-y-1">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group -mx-2 flex min-h-7 w-[calc(100%+16px)] items-center gap-2 rounded-lg px-2 text-left text-[13px] text-muted-foreground transition-colors hover:bg-fill hover:text-foreground cursor-pointer"
        >
          {isStreaming ? (
            <Loader2 className="scale-90 animate-spin text-primary" />
          ) : (
            <ChevronRight
              className={cn("scale-90 transition-transform duration-150", open && "rotate-90")}
            />
          )}
          <span className="shrink-0 font-medium">思考过程</span>
          {isStreaming && <span className="shrink-0 text-primary">思考中</span>}
          {!open && !isStreaming && summary && (
            <span aria-hidden="true" className="min-w-0 flex-1 truncate text-placeholder">
              {summary}
            </span>
          )}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div
          ref={previewRef}
          className={cn(
            "ml-3 border-l border-border-strong py-1 pl-3 text-[13px] leading-[1.55] text-muted-foreground whitespace-pre-wrap break-words",
            isStreaming && "max-h-32 overflow-y-auto",
          )}
        >
          {normalized || (isStreaming ? "正在整理思路…" : "已完成推理")}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function isStepBlock(block: AssistantChatItem["blocks"][number]): boolean {
  return block.type === "thinking" || block.type === "toolCall";
}

function AssistantMessageView({
  item,
  toolCalls,
  className,
}: {
  item: AssistantChatItem;
  toolCalls: Record<string, ToolCallState>;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const fullText = item.blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n\n");

  const handleCopy = () => {
    if (!fullText) return;
    void navigator.clipboard
      ?.writeText(fullText)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  const visibleBlocks = item.blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.type !== "toolCall" || Boolean(toolCalls[block.toolCallId]));

  return (
    <article data-active={copied || undefined} className={cn("group", className)}>
      <div>
        {visibleBlocks.map(({ block, index }, visibleIndex) => {
          const prevBlock = visibleIndex > 0 ? visibleBlocks[visibleIndex - 1].block : null;
          const spacing =
            visibleIndex === 0
              ? undefined
              : prevBlock && isStepBlock(prevBlock) && isStepBlock(block)
                ? "mt-1"
                : "mt-3";

          if (block.type === "thinking") {
            const isBlockStreaming = Boolean(item.isStreaming) && index === item.blocks.length - 1;
            return (
              <div key={`${item.id}-think-${index}`} className={spacing}>
                <ThinkingBlock
                  thinking={block.thinking}
                  redacted={block.redacted}
                  isStreaming={isBlockStreaming}
                />
              </div>
            );
          }
          if (block.type === "toolCall") {
            const call = toolCalls[block.toolCallId];
            if (!call) return null;
            return (
              <div key={`${item.id}-tc-${call.id}`} className={spacing}>
                <ToolCardHost toolCall={call} />
              </div>
            );
          }
          return (
            <div
              key={`${item.id}-text-${index}`}
              className={cn("text-[14px] text-foreground break-words", spacing)}
            >
              <MarkdownView text={block.text} />
              {item.isStreaming && index === item.blocks.length - 1 && (
                <span
                  aria-hidden="true"
                  className="ml-1 inline-block h-4 w-1 animate-pulse rounded-full bg-primary align-middle"
                />
              )}
            </div>
          );
        })}

        {item.blocks.length === 0 && item.isStreaming && (
          <div className="inline-flex items-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 className="scale-90 animate-spin text-primary" />
            <span>正在思考</span>
          </div>
        )}

        {item.stopReason === "aborted" && (
          <div className={cn("text-[13px] text-muted-foreground", visibleBlocks.length > 0 && "mt-2")}>
            已停止
          </div>
        )}

        {item.stopReason === "error" && !item.errorMessage && (
          <div
            className={cn(
              "flex items-center gap-2 text-[13px] text-muted-foreground",
              visibleBlocks.length > 0 && "mt-2",
            )}
          >
            <AlertCircle className="scale-90 text-destructive" />
            <span>执行中断</span>
          </div>
        )}

        {item.errorMessage && (
          <div
            className={cn(
              "flex items-start gap-2 text-[13px] text-foreground",
              visibleBlocks.length > 0 && "mt-2",
            )}
          >
            <AlertCircle className="scale-90 text-destructive" />
            <span className="break-words leading-[1.55]">{item.errorMessage}</span>
          </div>
        )}
      </div>

      {!item.isStreaming && fullText && (
        <div className="reveal mt-2 flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            aria-label="复制回复"
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[13px] transition-colors hover:bg-fill hover:text-foreground cursor-pointer",
              copied ? "text-primary" : "text-muted-foreground",
            )}
          >
            {copied ? <Check className="scale-75 text-primary" /> : <Copy className="scale-75" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      )}
    </article>
  );
}

function NoticeView({ item, className }: { item: SystemNoticeItem; className?: string }) {
  return (
    <div className={cn("flex items-start gap-2 text-[13px] text-muted-foreground", className)}>
      {item.tone === "error" ? (
        <AlertCircle className="scale-90 text-destructive" />
      ) : item.tone === "warning" ? (
        <AlertTriangle className="scale-90 text-muted-foreground" />
      ) : (
        <Info className="scale-90 text-muted-foreground" />
      )}
      <div className="min-w-0 flex-1 space-y-1 leading-[1.55]">
        <div className="font-medium text-foreground">{item.title}</div>
        {item.text && (
          <div className="whitespace-pre-wrap break-words text-muted-foreground">{item.text}</div>
        )}
      </div>
    </div>
  );
}

function ChatItemView({
  item,
  toolCalls,
  className,
}: {
  item: ChatItem;
  toolCalls: Record<string, ToolCallState>;
  className?: string;
}) {
  if (item.kind === "user") {
    return (
      <article className={cn("flex justify-end", className)}>
        <div className="max-w-[82%] space-y-2">
          <div className="rounded-2xl bg-fill px-4 py-2 text-[14px] leading-[1.65] text-foreground whitespace-pre-wrap break-words">
            {item.text}
          </div>
          {item.images.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.images.map((img, index) => (
                <img
                  key={`${item.id}-uimg-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`附件图像 ${index + 1}`}
                  className="max-h-40 rounded-xl object-contain"
                />
              ))}
            </div>
          )}
        </div>
      </article>
    );
  }
  if (item.kind === "assistant") {
    return <AssistantMessageView item={item} toolCalls={toolCalls} className={className} />;
  }
  return <NoticeView item={item} className={className} />;
}

export function MessageList({ children, readOnly = false }: MessageListProps) {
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
        className="h-full overflow-y-auto px-8 py-6"
      >
        <div className="mx-auto flex min-h-full max-w-[720px] flex-col">
          {items.length === 0 && !children && (
            readOnly ? (
              <div className="my-auto flex flex-col items-center py-12 text-center text-muted-foreground">
                <Archive />
                <p className="mt-4 text-sm">此归档对话暂无消息</p>
              </div>
            ) : (
              <div className="my-auto flex flex-col items-center py-12 text-center">
                <Earth className="text-primary" />
                <h2 className="mt-4 text-lg font-semibold tracking-tight text-foreground">
                  开始遥感分析
                </h2>
              </div>
            )
          )}

          {items.map((item, index) => {
            const prev = index > 0 ? items[index - 1] : null;
            const spacing =
              index === 0
                ? undefined
                : prev?.kind === "user" && item.kind === "assistant"
                  ? "mt-3"
                  : "mt-6";
            return (
              <ChatItemView
                key={item.id}
                item={item}
                toolCalls={toolCalls}
                className={spacing}
              />
            );
          })}

          {isCompacting && (
            <div
              className={cn(
                "inline-flex items-center gap-2 self-center text-[13px] text-muted-foreground",
                items.length > 0 && "mt-4",
              )}
            >
              <Loader2 className="scale-90 animate-spin text-primary" />
              <span>正在提炼上下文</span>
            </div>
          )}

          {retryNotice && (
            <div
              className={cn(
                "flex items-center gap-2 text-[13px] text-muted-foreground",
                (items.length > 0 || isCompacting) && "mt-4",
              )}
            >
              <AlertTriangle className="scale-90 text-muted-foreground" />
              <span>{retryNotice}</span>
            </div>
          )}

          {children && (
            <div className={cn((items.length > 0 || isCompacting || retryNotice) && "mt-4")}>
              {children}
            </div>
          )}
        </div>
      </div>

      {!isNearBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
          <button
            type="button"
            aria-label="回到底部"
            onClick={scrollToBottom}
            className="glass-strong pointer-events-auto flex size-10 items-center justify-center rounded-full text-foreground transition-colors hover:bg-fill cursor-pointer"
          >
            <ArrowDown />
          </button>
        </div>
      )}
    </div>
  );
}

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  Check,
  ChevronRight,
  Compass,
  Copy,
  Earth,
  Info,
  Layers,
  Loader2,
  Sparkles,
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
  onOpenAsset?: (assetId: string) => void;
  onStarterSelect?: (prompt: string) => void;
}

const STARTERS = [
  {
    icon: Layers,
    title: "勘查项目影像",
    prompt: "请勘查当前工作区里的影像文件，汇总坐标系、波段与尺寸信息。",
  },
  {
    icon: Compass,
    title: "制定分析方案",
    prompt: "/plan 请结合当前项目数据，帮我制定一份遥感分析方案。",
  },
  {
    icon: Sparkles,
    title: "生成影像快视图",
    prompt: "请为工作区中的主影像生成概览视图并在地图中展示。",
  },
] as const;

function ThinkingBlock({ thinking }: { thinking: string; redacted?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="inline-flex h-8 items-center gap-1 rounded-lg px-1 text-sm text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          <ChevronRight
            className={cn("transition-transform duration-150", open && "rotate-90")}
          />
          <span>思考过程</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 pl-8 text-sm leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {thinking || "已完成推理"}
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

  return (
    <article data-active={copied || undefined} className="group space-y-4">
      <div className="space-y-4">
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
              className="text-base leading-relaxed text-foreground break-words"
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
          <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="animate-spin text-primary" />
            <span>正在思考</span>
          </div>
        )}

        {item.stopReason === "aborted" && (
          <div className="text-sm text-muted-foreground">已停止</div>
        )}

        {item.stopReason === "error" && !item.errorMessage && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AlertCircle className="text-destructive" />
            <span>执行中断</span>
          </div>
        )}

        {item.errorMessage && (
          <div className="flex items-start gap-2 text-sm text-foreground">
            <AlertCircle className="text-destructive" />
            <span className="break-words leading-6">{item.errorMessage}</span>
          </div>
        )}
      </div>

      {!item.isStreaming && fullText && (
        <div className="reveal flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            aria-label="复制回复"
            className={cn(
              "inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm transition-colors hover:bg-fill hover:text-foreground cursor-pointer",
              copied ? "text-primary" : "text-muted-foreground",
            )}
          >
            {copied ? <Check className="text-primary" /> : <Copy />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      )}
    </article>
  );
}

function NoticeView({ item }: { item: SystemNoticeItem }) {
  return (
    <div className="flex items-start gap-2 text-sm text-muted-foreground">
      {item.tone === "error" ? (
        <AlertCircle className="text-destructive" />
      ) : item.tone === "warning" ? (
        <AlertTriangle className="text-muted-foreground" />
      ) : (
        <Info className="text-muted-foreground" />
      )}
      <div className="min-w-0 flex-1 space-y-1 leading-6">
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
  onOpenAsset,
}: {
  item: ChatItem;
  toolCalls: Record<string, ToolCallState>;
  onOpenAsset?: (assetId: string) => void;
}) {
  if (item.kind === "user") {
    return (
      <article className="flex justify-end">
        <div className="max-w-[82%] space-y-3">
          <div className="rounded-3xl bg-fill px-5 py-3 text-base leading-relaxed text-foreground whitespace-pre-wrap break-words">
            {item.text}
          </div>
          {item.images.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.images.map((img, index) => (
                <img
                  key={`${item.id}-uimg-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`附件图像 ${index + 1}`}
                  className="max-h-40 rounded-2xl object-contain"
                />
              ))}
            </div>
          )}
        </div>
      </article>
    );
  }
  if (item.kind === "assistant") {
    return <AssistantMessageView item={item} toolCalls={toolCalls} onOpenAsset={onOpenAsset} />;
  }
  return <NoticeView item={item} />;
}

export function MessageList({ children, readOnly = false, onOpenAsset, onStarterSelect }: MessageListProps) {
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
    <div className="relative min-h-0 flex-1 bg-surface">
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="h-full overflow-y-auto px-8 py-8"
      >
        <div className="mx-auto flex min-h-full max-w-[720px] flex-col gap-12">
          {items.length === 0 && !children && (
            readOnly ? (
              <div className="my-auto flex flex-col items-center py-12 text-center text-muted-foreground">
                <Archive />
                <p className="mt-4 text-sm">此归档对话暂无消息</p>
              </div>
            ) : (
              <div className="my-auto flex flex-col items-center py-12 text-center">
                <Earth className="text-foreground" />
                <h2 className="mt-4 text-lg font-semibold tracking-tight text-foreground">
                  今天想分析哪片区域？
                </h2>

                <div className="mt-8 flex w-full max-w-sm flex-col gap-1 text-left">
                  {STARTERS.map(({ icon: Icon, title, prompt }) => (
                    <button
                      key={title}
                      type="button"
                      onClick={() => onStarterSelect?.(prompt)}
                      className="flex h-12 items-center gap-3 rounded-xl px-4 text-left text-sm font-medium text-foreground transition-colors hover:bg-fill cursor-pointer"
                    >
                      <Icon className="text-muted-foreground" />
                      <span>{title}</span>
                    </button>
                  ))}
                </div>
              </div>
            )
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
            <div className="inline-flex items-center gap-2 self-center text-sm text-muted-foreground">
              <Loader2 className="animate-spin text-primary" />
              <span>正在提炼上下文</span>
            </div>
          )}

          {retryNotice && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <AlertTriangle className="text-muted-foreground" />
              <span>{retryNotice}</span>
            </div>
          )}

          {children}
        </div>
      </div>

      {!isNearBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
          <button
            type="button"
            aria-label="回到底部"
            onClick={scrollToBottom}
            className="pointer-events-auto flex size-10 items-center justify-center rounded-full bg-surface text-foreground shadow-overlay transition-colors hover:bg-fill cursor-pointer"
          >
            <ArrowDown />
          </button>
        </div>
      )}
    </div>
  );
}

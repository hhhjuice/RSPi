import {
  AlertTriangle,
  ArrowDown,
  Brain,
  Check,
  ChevronRight,
  Compass,
  Copy,
  Info,
  Layers,
  Loader2,
  Satellite,
  Sparkles,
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
  onStarterSelect?: (prompt: string) => void;
}

const STARTERS = [
  {
    icon: Layers,
    title: "勘查项目影像",
    desc: "查看工作区中的遥感影像坐标系、波段与分辨率",
    prompt: "请勘查当前工作区里的影像文件，汇总坐标系、波段与尺寸信息。",
  },
  {
    icon: Compass,
    title: "制定分析方案",
    desc: "先梳理可行步骤与数据源，确认后再执行",
    prompt: "/plan 请结合当前项目数据，帮我制定一份遥感分析方案。",
  },
  {
    icon: Sparkles,
    title: "生成影像快视图",
    desc: "快速渲染真彩色或假彩色视图并在地图中查看",
    prompt: "请为工作区中的主影像生成概览视图并在地图中展示。",
  },
] as const;

function ThinkingBlock({ thinking, redacted }: { thinking: string; redacted?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="rounded-xl bg-background/75 text-xs transition-colors"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 transition-transform duration-150", open && "rotate-90")}
          />
          <Brain className="h-3.5 w-3.5 text-primary/70" />
          <span className="font-medium">
            {redacted ? "思考过程" : "思考过程"}
          </span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border/70 px-3.5 py-2.5 text-[12px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
        {thinking || "（已完成推理）"}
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
    void navigator.clipboard?.writeText(fullText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <article className="group flex gap-3">
      <div className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-primary">
        <Satellite className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1 space-y-2.5">
        <div className="flex items-center gap-2 text-[11.5px] text-subtle-foreground">
          <span className="font-semibold text-foreground">RSPi</span>
          {item.isStreaming && (
            <span className="inline-flex items-center gap-1 text-primary">
              <Loader2 className="h-3 w-3 animate-spin" />
              分析中
            </span>
          )}
          {item.stopReason === "aborted" && <Badge variant="warning">已停止</Badge>}
          {item.stopReason === "error" && <Badge variant="destructive">执行中断</Badge>}
        </div>

        <div className="space-y-2.5">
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
              <div key={`${item.id}-text-${index}`} className="text-[14px] leading-relaxed text-foreground break-words">
                <MarkdownView text={block.text} />
                {item.isStreaming && index === item.blocks.length - 1 && (
                  <span
                    aria-hidden="true"
                    className="ml-1 inline-block h-4 w-1.5 animate-pulse rounded-xs bg-primary align-middle"
                  />
                )}
              </div>
            );
          })}

          {item.blocks.length === 0 && item.isStreaming && (
            <div className="inline-flex items-center gap-2 rounded-full bg-background px-3 py-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              正在思考…
            </div>
          )}

          {item.errorMessage && (
            <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50/70 px-3.5 py-2.5 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{item.errorMessage}</span>
            </div>
          )}
        </div>

        {!item.isStreaming && fullText && (
          <div className="flex items-center gap-1 pt-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              onClick={handleCopy}
              aria-label="复制回复"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-subtle-foreground transition-colors hover:bg-black/[0.045] hover:text-foreground cursor-pointer"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

function NoticeView({ item }: { item: SystemNoticeItem }) {
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-2xl border px-3.5 py-2.5 text-xs",
        item.tone === "error"
          ? "border-red-200/80 bg-red-50/70 text-red-800"
          : item.tone === "warning"
            ? "border-amber-200/80 bg-amber-50/70 text-amber-950"
            : "border-border bg-background/75 text-muted-foreground",
      )}
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium text-foreground">{item.title}</div>
        {item.text && (
          <div className="whitespace-pre-wrap break-words text-[12px] leading-relaxed opacity-90">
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
      <article className="flex justify-end">
        <div className="max-w-[82%] space-y-2">
          <div className="rounded-2xl rounded-tr-md bg-primary px-4 py-2.5 text-[14px] leading-relaxed text-primary-foreground whitespace-pre-wrap break-words shadow-xs">
            {item.text}
          </div>
          {item.images.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.images.map((img, index) => (
                <img
                  key={`${item.id}-uimg-${index}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt={`附件图像 ${index + 1}`}
                  className="max-h-40 rounded-xl border border-border object-contain shadow-card"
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

export function MessageList({ children, onOpenAsset, onStarterSelect }: MessageListProps) {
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
        className="h-full overflow-y-auto px-5 py-6"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-6">
          {items.length === 0 && !children && (
            <div className="my-auto flex flex-col items-center py-12 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-primary shadow-card">
                <Satellite className="h-6 w-6" />
              </div>
              <h2 className="mt-4 text-[18px] font-semibold tracking-tight text-foreground">
                今天想分析哪片区域？
              </h2>
              <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-muted-foreground">
                直接描述遥感分析目标，或将影像文件拖入下方输入框即可开始。
              </p>

              <div className="mt-7 grid w-full max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-3 text-left">
                {STARTERS.map(({ icon: Icon, title, desc, prompt }) => (
                  <button
                    key={title}
                    type="button"
                    onClick={() => onStarterSelect?.(prompt)}
                    className="group flex flex-col gap-2 rounded-2xl border border-border bg-background/60 p-3.5 transition-all duration-150 hover:border-primary/30 hover:bg-surface hover:shadow-float cursor-pointer"
                  >
                    <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-surface text-primary shadow-card transition-colors group-hover:bg-accent">
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="text-[13px] font-semibold text-foreground">{title}</div>
                    <div className="text-[11.5px] leading-relaxed text-muted-foreground">{desc}</div>
                  </button>
                ))}
              </div>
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
            <div className="inline-flex items-center gap-2 self-center rounded-full border border-border bg-background px-3.5 py-1.5 text-xs text-muted-foreground shadow-card">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              正在提炼上下文…
            </div>
          )}

          {retryNotice && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/75 px-3.5 py-2 text-xs text-amber-900">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{retryNotice}</span>
            </div>
          )}

          {children}
        </div>
      </div>

      {!isNearBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
          <Button
            variant="outline"
            size="xs"
            onClick={scrollToBottom}
            className="glass-surface pointer-events-auto rounded-full shadow-float"
          >
            <ArrowDown className="h-3 w-3" />
            回到底部
          </Button>
        </div>
      )}
    </div>
  );
}

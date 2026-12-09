import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, AlertTriangle, Archive, ArrowDown, Check, ChevronRight, Copy, Earth, Info, Loader2 } from "@/components/icons";
import { cn } from "@/lib/utils";
import { type AssistantChatItem, type ChatItem, useChatStore } from "@/stores/chat-store";
import { CollapsibleStepRow } from "./default-tool-card";
import { ToolCardHost } from "./tool-registry";

const LazyMarkdownView = lazy(() => import("@/components/markdown").then((m) => ({ default: m.MarkdownView })));
export interface MessageListProps { children?: ReactNode; readOnly?: boolean; }

export function splitCompletedMarkdownBlocks(text: string): { completed: string[]; tail: string } {
  const lines = text.split("\n"), completed: string[] = [];
  let inFence = false, fenceChar = "", start = 0, offset = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i], m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!inFence) { inFence = true; fenceChar = m[1][0]; }
      else if (m[1][0] === fenceChar && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) inFence = false;
    }
    offset += line.length + 1;
    if (!inFence && line === "" && i > 0 && !/^\|/.test(lines[i - 1])) {
      const chunk = text.slice(start, offset).trim();
      if (chunk) completed.push(chunk);
      start = offset;
    }
  }
  return { completed, tail: text.slice(start) };
}

const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return <Suspense fallback={<div className="chat-markdown whitespace-pre-wrap">{text}</div>}><LazyMarkdownView text={text} /></Suspense>;
});

const StreamingMarkdown = memo(function StreamingMarkdown({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  const parts = useMemo(() => (isStreaming && text.length > 256 ? splitCompletedMarkdownBlocks(text) : null), [text, isStreaming]);
  if (!parts || !parts.completed.length) return <MarkdownBlock text={text} />;
  return <>{parts.completed.map((c, i) => <MarkdownBlock key={i} text={c} />)}{parts.tail && <MarkdownBlock text={parts.tail} />}</>;
});

const ThinkingBlock = memo(function ThinkingBlock({ thinking, isStreaming = false }: { thinking: string; redacted?: boolean; isStreaming?: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const prevStreaming = useRef(isStreaming), previewRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (prevStreaming.current && !isStreaming) setUserOpen(null); prevStreaming.current = isStreaming; }, [isStreaming]);
  const open = userOpen ?? isStreaming;
  const normalized = useMemo(() => thinking.replace(/\r\n?/g, "\n").replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n").trim(), [thinking]);
  const summary = useMemo(() => (normalized.split("\n").find((l) => l.trim().length > 0) ?? "").replace(/\s+/g, " ").trim(), [normalized]);
  useEffect(() => { if (isStreaming && open && previewRef.current) previewRef.current.scrollTop = previewRef.current.scrollHeight; }, [isStreaming, open, normalized]);

  return (
    <CollapsibleStepRow open={open} onOpenChange={setUserOpen}
      trigger={<>
        {isStreaming ? <Loader2 className="scale-90 animate-spin text-primary" /> : <ChevronRight className={cn("scale-90 text-muted-foreground transition-transform duration-150", open && "rotate-90")} />}
        <span className="shrink-0 font-medium text-muted-foreground group-hover:text-foreground">思考过程</span>
        {isStreaming && <span className="shrink-0 text-primary">思考中</span>}
        {!open && !isStreaming && summary && <span aria-hidden="true" className="min-w-0 flex-1 truncate text-placeholder">{summary}</span>}
      </>}>
      <div ref={previewRef} className={cn("ml-3 border-l border-border-strong py-1 pl-3 text-[13px] leading-[1.55] text-muted-foreground whitespace-pre-wrap break-words", isStreaming && "max-h-32 overflow-y-auto")}>
        {normalized || (isStreaming ? "正在整理思路…" : "已完成推理")}
      </div>
    </CollapsibleStepRow>
  );
});

const ToolCallSlot = memo(function ToolCallSlot({ toolCallId, className }: { toolCallId: string; className?: string }) {
  const call = useChatStore((s) => s.toolCalls[toolCallId]);
  return call ? <div className={className}><ToolCardHost toolCall={call} /></div> : null;
});

const isStep = (b: AssistantChatItem["blocks"][number]) => b.type === "thinking" || b.type === "toolCall";

const AssistantMessageView = memo(function AssistantMessageView({ item, className }: { item: AssistantChatItem; className?: string }) {
  const [copied, setCopied] = useState(false);
  const fullText = useMemo(() => item.blocks.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n\n"), [item.blocks]);
  const copy = () => fullText && void navigator.clipboard?.writeText(fullText).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});

  return (
    <article data-active={copied || undefined} className={cn("group", className)}>
      <div>
        {item.blocks.map((block, i) => {
          const prev = i > 0 ? item.blocks[i - 1] : null, sp = i === 0 ? undefined : prev && isStep(prev) && isStep(block) ? "mt-1" : "mt-3";
          if (block.type === "thinking") return <div key={`${item.id}-think-${i}`} className={sp}><ThinkingBlock thinking={block.thinking} redacted={block.redacted} isStreaming={item.isStreaming && i === item.blocks.length - 1} /></div>;
          if (block.type === "toolCall") return <ToolCallSlot key={`${item.id}-tc-${block.toolCallId}`} toolCallId={block.toolCallId} className={sp} />;
          const tail = item.isStreaming && i === item.blocks.length - 1;
          return (
            <div key={`${item.id}-text-${i}`} className={cn("text-[14px] text-foreground break-words", sp)}>
              <StreamingMarkdown text={block.text} isStreaming={tail} />
              {tail && <span aria-hidden="true" className="ml-1 inline-block h-4 w-1 animate-pulse rounded-full bg-primary align-middle" />}
            </div>
          );
        })}
        {!item.blocks.length && item.isStreaming && <div className="inline-flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="scale-90 animate-spin text-primary" /><span>正在思考</span></div>}
        {item.stopReason === "aborted" && <div className={cn("text-[13px] text-muted-foreground", item.blocks.length > 0 && "mt-2")}>已停止</div>}
        {item.stopReason === "error" && !item.errorMessage && <div className={cn("flex items-center gap-2 text-[13px] text-muted-foreground", item.blocks.length > 0 && "mt-2")}><AlertCircle className="scale-90 text-destructive" /><span>执行中断</span></div>}
        {item.errorMessage && <div className={cn("flex items-start gap-2 text-[13px] text-foreground", item.blocks.length > 0 && "mt-2")}><AlertCircle className="scale-90 text-destructive" /><span className="break-words leading-[1.55]">{item.errorMessage}</span></div>}
      </div>
      {!item.isStreaming && fullText && (
        <div className="reveal mt-2 flex items-center gap-1">
          <button type="button" onClick={copy} aria-label="复制回复"
            className={cn("inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[13px] transition-colors hover:bg-fill hover:text-foreground cursor-pointer", copied ? "text-primary" : "text-muted-foreground")}>
            {copied ? <Check className="scale-75 text-primary" /> : <Copy className="scale-75" />}<span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      )}
    </article>
  );
});

const ChatItemView = memo(function ChatItemView({ item, className }: { item: ChatItem; className?: string }) {
  if (item.kind === "user") {
    return (
      <article className={cn("flex justify-end", className)}>
        <div className="max-w-[82%] space-y-2">
          <div className="rounded-2xl bg-fill px-4 py-2 text-[14px] leading-[1.65] text-foreground whitespace-pre-wrap break-words">{item.text}</div>
          {item.images.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.images.map((img, i) => <img key={`${item.id}-uimg-${i}`} src={`data:${img.mimeType};base64,${img.data}`} alt={`附件图像 ${i + 1}`} className="max-h-40 rounded-xl object-contain" />)}
            </div>
          )}
        </div>
      </article>
    );
  }
  if (item.kind === "assistant") return <AssistantMessageView item={item} className={className} />;
  return (
    <div className={cn("flex items-start gap-2 text-[13px] text-muted-foreground", className)}>
      {item.tone === "error" ? <AlertCircle className="scale-90 text-destructive" /> : item.tone === "warning" ? <AlertTriangle className="scale-90 text-muted-foreground" /> : <Info className="scale-90 text-muted-foreground" />}
      <div className="min-w-0 flex-1 space-y-1 leading-[1.55]">
        <div className="font-medium text-foreground">{item.title}</div>
        {item.text && <div className="whitespace-pre-wrap break-words text-muted-foreground">{item.text}</div>}
      </div>
    </div>
  );
});

export function MessageList({ children, readOnly = false }: MessageListProps) {
  const items = useChatStore((s) => s.items), isCompacting = useChatStore((s) => s.isCompacting), retryNotice = useChatStore((s) => s.retryNotice);
  const scrollerRef = useRef<HTMLDivElement | null>(null), [isNearBottom, setIsNearBottom] = useState(true);

  useEffect(() => {
    if (!isNearBottom) return;
    const id = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => { if (scrollerRef.current) scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight; })
      : (scrollerRef.current && (scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight), 0);
    return () => { if (id && typeof cancelAnimationFrame === "function") cancelAnimationFrame(id); };
  }, [items, isCompacting, retryNotice, children, isNearBottom]);

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollerRef} onScroll={() => { const el = scrollerRef.current; if (el) setIsNearBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80); }} className="h-full overflow-y-auto px-8 py-6">
        <div className="mx-auto flex min-h-full max-w-[720px] flex-col">
          {!items.length && !children && (
            readOnly
              ? <div className="my-auto flex flex-col items-center py-12 text-center text-muted-foreground"><Archive /><p className="mt-4 text-sm">此归档对话暂无消息</p></div>
              : <div className="my-auto flex flex-col items-center py-12 text-center"><Earth className="text-primary" /><h2 className="mt-4 text-lg font-semibold tracking-tight text-foreground">开始遥感分析</h2></div>
          )}
          {items.map((item, i) => <ChatItemView key={item.id} item={item} className={i === 0 ? undefined : items[i - 1]?.kind === "user" && item.kind === "assistant" ? "mt-3" : "mt-6"} />)}
          {isCompacting && <div className={cn("inline-flex items-center gap-2 self-center text-[13px] text-muted-foreground", items.length > 0 && "mt-4")}><Loader2 className="scale-90 animate-spin text-primary" /><span>正在提炼上下文</span></div>}
          {retryNotice && <div className={cn("flex items-center gap-2 text-[13px] text-muted-foreground", (items.length > 0 || isCompacting) && "mt-4")}><AlertTriangle className="scale-90 text-muted-foreground" /><span>{retryNotice}</span></div>}
          {children && <div className={cn((items.length > 0 || isCompacting || retryNotice) && "mt-4")}>{children}</div>}
        </div>
      </div>
      {!isNearBottom && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
          <button type="button" aria-label="回到底部" onClick={() => { if (scrollerRef.current) { scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight; setIsNearBottom(true); } }}
            className="glass-strong pointer-events-auto flex size-10 items-center justify-center rounded-full text-foreground transition-colors hover:bg-fill cursor-pointer"><ArrowDown /></button>
        </div>
      )}
    </div>
  );
}

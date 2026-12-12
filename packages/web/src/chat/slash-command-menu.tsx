import { useEffect, useRef } from "react";
import { AtSign, Paperclip } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { ResolvedSlashCommand } from "./slash-commands";

export interface SlashCommandMenuProps {
  closing?: boolean; commands: readonly ResolvedSlashCommand[]; activeIndex: number;
  onHighlight: (index: number) => void; onSelect: (command: ResolvedSlashCommand) => void;
  showUploadAction?: boolean; uploadDisabled?: boolean;
  onUploadClick?: () => void; onReferenceClick?: () => void; onClose?: () => void;
}

export function SlashCommandMenu({
  closing, commands, activeIndex, onHighlight, onSelect, showUploadAction = false, uploadDisabled = false, onUploadClick, onReferenceClick, onClose,
}: SlashCommandMenuProps) {
  const containerRef = useRef<HTMLDivElement>(null), listRef = useRef<HTMLDivElement>(null);

  useEffect(() => { listRef.current?.querySelector<HTMLElement>("[data-active='true']")?.scrollIntoView?.({ block: "nearest" }); }, [activeIndex]);
  useEffect(() => {
    if (!showUploadAction || !onClose) return;
    const onDown = (e: MouseEvent) => { if (containerRef.current && !containerRef.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", onDown); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [showUploadAction, onClose]);

  const uploadBtn = showUploadAction && onUploadClick && (
    <button type="button" disabled={uploadDisabled} title={uploadDisabled ? "请先选择项目" : undefined}
      onMouseDown={(e) => e.preventDefault()} onClick={onUploadClick}
      className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer">
      <Paperclip className="text-muted-foreground" /><span>上传文件</span>
    </button>
  );

  return (
    <div ref={containerRef} inert={closing} aria-hidden={closing} data-state={closing ? "closed" : "open"} role="listbox" aria-label="快捷命令列表" className="glass-strong animate-popover-in absolute inset-x-0 bottom-full z-30 mb-2 rounded-2xl p-2">
      {!onReferenceClick && uploadBtn}
      <div ref={listRef} className="max-h-[360px] overflow-y-auto">
        {commands.length === 0 ? (
          <div className="flex h-10 items-center px-3 text-sm text-muted-foreground">没有匹配的命令</div>
        ) : commands.map((cmd, idx) => (
          <button key={cmd.name} type="button" role="option" aria-selected={idx === activeIndex} data-active={idx === activeIndex}
            title={cmd.description || undefined} onMouseEnter={() => onHighlight(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => onSelect(cmd)}
            className={cn("flex min-h-10 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer", idx === activeIndex ? "bg-fill" : "hover:bg-fill")}>
            <span className="shrink-0 font-medium text-foreground">/{cmd.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{cmd.title}</span>
          </button>
        ))}
      </div>
      {showUploadAction && onReferenceClick && (
        <>
          {uploadBtn}
          <button type="button" onClick={onReferenceClick} className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill cursor-pointer">
            <AtSign className="text-muted-foreground" /><span>引用项目文件</span>
          </button>
        </>
      )}
    </div>
  );
}

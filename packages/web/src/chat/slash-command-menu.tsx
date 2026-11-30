import { useEffect, useRef } from "react";
import { AtSign, Paperclip } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { ResolvedSlashCommand } from "./slash-commands";

export interface SlashCommandMenuProps {
  commands: readonly ResolvedSlashCommand[];
  activeIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (command: ResolvedSlashCommand) => void;
  showUploadAction?: boolean;
  uploadDisabled?: boolean;
  onUploadClick?: () => void;
  onReferenceClick?: () => void;
  onClose?: () => void;
}

export function SlashCommandMenu({
  commands,
  activeIndex,
  onHighlight,
  onSelect,
  showUploadAction = false,
  uploadDisabled = false,
  onUploadClick,
  onReferenceClick,
  onClose,
}: SlashCommandMenuProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    active?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  useEffect(() => {
    if (!showUploadAction || !onClose) return;
    const handlePointer = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [showUploadAction, onClose]);

  const uploadAction = showUploadAction && onUploadClick && (
    <button
      type="button"
      disabled={uploadDisabled}
      title={uploadDisabled ? "请先选择项目" : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onUploadClick}
      className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
    >
      <Paperclip className="text-muted-foreground" />
      <span>上传文件</span>
    </button>
  );

  return (
    <div
      ref={containerRef}
      role="listbox"
      aria-label="快捷命令列表"
      data-glass=""
      className="glass-strong animate-popover-in absolute inset-x-0 bottom-full z-30 mb-2 rounded-2xl p-2"
    >
      {!onReferenceClick && uploadAction}

      <div ref={listRef} className="max-h-[360px] overflow-y-auto">
        {commands.length === 0 ? (
          <div className="flex h-10 items-center px-3 text-sm text-muted-foreground">没有匹配的命令</div>
        ) : (
          commands.map((cmd, index) => {
            const active = index === activeIndex;
            return (
              <button
                key={cmd.name}
                type="button"
                role="option"
                aria-selected={active}
                data-active={active}
                title={cmd.description || undefined}
                onMouseEnter={() => onHighlight(index)}
                onMouseDown={(e) => {
                  // Prevent textarea blur before selection triggers
                  e.preventDefault();
                }}
                onClick={() => onSelect(cmd)}
                className={cn(
                  "flex min-h-10 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer",
                  active ? "bg-fill" : "hover:bg-fill",
                )}
              >
                <span className="shrink-0 font-medium text-foreground">/{cmd.name}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{cmd.title}</span>
              </button>
            );
          })
        )}
      </div>

      {showUploadAction && onReferenceClick && (
        <>
          {uploadAction}
          <button
            type="button"
            onClick={onReferenceClick}
            className="flex h-10 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-foreground transition-colors hover:bg-fill cursor-pointer"
          >
            <AtSign className="text-muted-foreground" />
            <span>引用项目内容</span>
          </button>
        </>
      )}
    </div>
  );
}

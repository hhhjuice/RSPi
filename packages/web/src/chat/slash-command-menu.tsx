import {
  BookOpen,
  ClipboardList,
  Compass,
  Download,
  FileText,
  Minimize2,
  Paperclip,
  ShieldOff,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import type { ResolvedSlashCommand } from "./slash-commands";

function CommandIcon({ name, source }: { name: string; source: ResolvedSlashCommand["source"] }) {
  const cls = "h-3.5 w-3.5 shrink-0";
  switch (name) {
    case "compact":
      return <Minimize2 className={cls} />;
    case "plan":
      return <Compass className={cls} />;
    case "todos":
      return <ClipboardList className={cls} />;
    case "memory":
      return <BookOpen className={cls} />;
    case "export":
      return <Download className={cls} />;
    case "yolo":
      return <ShieldOff className={cls} />;
    default:
      if (source === "skill") return <Sparkles className={cls} />;
      if (source === "prompt") return <FileText className={cls} />;
      return <Terminal className={cls} />;
  }
}

export interface SlashCommandMenuProps {
  commands: readonly ResolvedSlashCommand[];
  activeIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (command: ResolvedSlashCommand) => void;
  showUploadAction?: boolean;
  uploadDisabled?: boolean;
  onUploadClick?: () => void;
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

  return (
    <div
      ref={containerRef}
      role="listbox"
      aria-label="快捷命令列表"
      className="animate-popover-in absolute inset-x-0 bottom-full z-30 mb-2 overflow-hidden rounded-2xl border border-black/[0.09] bg-white/[0.96] backdrop-blur-xl shadow-popover"
    >
      {showUploadAction && onUploadClick && (
        <div className="border-b border-border p-1.5">
          <button
            type="button"
            disabled={uploadDisabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onUploadClick()}
            className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-accent/80 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
              <Paperclip className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-foreground">上传文件</div>
              <p className="truncate text-[11.5px] text-subtle-foreground">
                {uploadDisabled
                  ? "请先选择工作区项目再上传文件"
                  : "选择遥感影像、矢量、文档或图片发送给 Agent"}
              </p>
            </div>
          </button>
        </div>
      )}

      <div className="flex items-center justify-between border-b border-border px-3.5 py-2 text-[11px] text-subtle-foreground">
        <span className="font-medium text-muted-foreground">快捷命令</span>
        <span className="hidden sm:inline">↑↓ 选择 · Enter 确认 · Tab 补全 · Esc 关闭</span>
      </div>

      <div ref={listRef} className="max-h-[360px] overflow-y-auto p-1.5">
        {commands.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-subtle-foreground">
            没有匹配的命令
          </div>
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
                onMouseEnter={() => onHighlight(index)}
                onMouseDown={(e) => {
                  // Prevent textarea blur before selection triggers
                  e.preventDefault();
                }}
                onClick={() => onSelect(cmd)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer",
                  active ? "bg-accent/90 text-foreground" : "text-foreground hover:bg-black/[0.04]",
                )}
              >
                <div
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors",
                    active ? "bg-primary text-primary-foreground shadow-xs" : "bg-black/[0.05] text-muted-foreground",
                  )}
                >
                  <CommandIcon name={cmd.name} source={cmd.source} />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[12.5px] font-semibold text-foreground">
                      /{cmd.name}
                    </span>
                    {cmd.argHint && (
                      <span className="font-mono text-[11px] text-subtle-foreground">
                        {cmd.argHint}
                      </span>
                    )}
                    <span className="text-[12px] font-medium text-muted-foreground">
                      {cmd.title}
                    </span>
                  </div>
                  <p className="truncate text-[11.5px] text-subtle-foreground">
                    {cmd.description}
                  </p>
                </div>

                <span
                  className={cn(
                    "shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium",
                    active
                      ? "bg-primary/12 text-primary"
                      : "text-subtle-foreground",
                  )}
                >
                  {cmd.mode === "execute" ? "直达" : "填入"}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

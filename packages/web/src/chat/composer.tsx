import type { ContextUsage, PermissionMode, SlashCommandItem, ThinkingLevel } from "@rspi/protocol";
import {
  ArrowUp,
  File as FileIcon,
  FileImage,
  ListPlus,
  Loader2,
  Plus,
  Square,
  X,
  Zap,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { useChatStore } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import type { SendPromptInput } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { ModelPickerPopover } from "./model-picker-popover";
import { PermissionModeButton } from "./permission-mode-button";
import { SlashCommandMenu } from "./slash-command-menu";
import {
  extractSlashQuery,
  filterSlashCommands,
  mergeSlashCommands,
  parseCompactCommand,
  type ResolvedSlashCommand,
} from "./slash-commands";

const VISION_IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/i;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

interface UploadedComposerFile {
  id: string;
  path: string;
  name: string;
  image?: { type: "image"; data: string; mimeType: string };
}

function readImageBase64(file: File): Promise<{ type: "image"; data: string; mimeType: string } | undefined> {
  if (!VISION_IMAGE_MIME.test(file.type) || file.size > MAX_INLINE_IMAGE_BYTES) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        resolve(undefined);
        return;
      }
      const comma = reader.result.indexOf(",");
      if (comma < 0) {
        resolve(undefined);
        return;
      }
      resolve({
        type: "image",
        data: reader.result.slice(comma + 1),
        mimeType: file.type,
      });
    };
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}

export interface ComposerProps {
  isRunning: boolean;
  isDormant?: boolean;
  disabled: boolean;
  projectId?: string | null;
  sessionId?: string | null;
  currentModel?: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: readonly ThinkingLevel[];
  permissionMode?: PermissionMode;
  contextUsage?: ContextUsage;
  slashCommands?: readonly SlashCommandItem[];
  attachments?: string[];
  onRemoveAttachment?: (assetId: string) => void;
  onSelectModel?: (provider: string, modelId: string) => Promise<boolean> | boolean;
  onSelectThinkingLevel?: (level: ThinkingLevel) => Promise<boolean> | boolean;
  onSelectPermissionMode?: (mode: PermissionMode) => Promise<boolean> | boolean;
  onSend: (input: SendPromptInput) => Promise<boolean> | boolean;
  onCompact?: (customInstructions?: string) => Promise<boolean> | boolean;
  onAbort: () => void;
}

function ContextRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - clamped / 100);
  const stroke = clamped >= 85 ? "#d92d20" : clamped >= 70 ? "#d97706" : "#0b5d73";
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" className="-rotate-90 shrink-0" aria-hidden="true">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="rgba(15,23,42,0.12)" strokeWidth="2" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke={stroke}
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

let uploadedSeq = 1;

export function Composer({
  isRunning,
  disabled,
  projectId,
  sessionId,
  currentModel,
  thinkingLevel,
  availableThinkingLevels,
  permissionMode = "default",
  contextUsage,
  slashCommands = [],
  attachments = [],
  onRemoveAttachment,
  onSelectModel,
  onSelectThinkingLevel,
  onSelectPermissionMode,
  onSend,
  onCompact,
  onAbort,
}: ComposerProps) {
  const [draft, setDraft] = useState({ text: "" });
  const { text } = draft;
  const [sending, setSending] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [draggingFile, setDraggingFile] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedComposerFile[]>([]);
  const [modelSupportsVision, setModelSupportsVision] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const queue = useChatStore((s) => s.queue);
  const editorPrefill = useUiRequestStore((s) => s.editorPrefill);
  const consumeEditorPrefill = useUiRequestStore((s) => s.consumeEditorPrefill);
  const widgets = useUiRequestStore((s) => s.widgets);
  const statuses = useUiRequestStore((s) => s.statuses);
  const openSettings = useLayoutStore((s) => s.openSettings);

  useEffect(() => {
    setUploadedFiles([]);
    setPlusMenuOpen(false);
  }, [projectId, sessionId]);

  useEffect(() => {
    if (!editorPrefill) return;
    setDraft({ text: editorPrefill.text });
    setMenuDismissed(true);
    setPlusMenuOpen(false);
    consumeEditorPrefill();
  }, [editorPrefill, consumeEditorPrefill]);

  const fileReference = useWorkspaceStore((s) => s.fileReference);
  useEffect(() => {
    if (!fileReference) return;
    const reference = JSON.stringify(fileReference.path);
    setDraft((current) => ({
      text: current.text ? current.text.trimEnd() + " " + reference : reference,
    }));
    useWorkspaceStore.setState({ fileReference: null });
    textareaRef.current?.focus();
  }, [fileReference]);

  // Smooth auto-height textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  const allCommands = useMemo(() => mergeSlashCommands(slashCommands), [slashCommands]);
  const slashQuery = extractSlashQuery(text);
  const slashMenuOpen = !disabled && slashQuery !== null && !menuDismissed;
  const menuOpen = !disabled && (plusMenuOpen || slashMenuOpen);
  const filteredCommands = useMemo(
    () => (slashMenuOpen && slashQuery !== null ? filterSlashCommands(allCommands, slashQuery) : allCommands),
    [allCommands, slashMenuOpen, slashQuery],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [slashQuery, plusMenuOpen]);

  const aboveWidgets = Object.entries(widgets).filter(
    ([, widget]) => widget.placement !== "belowEditor",
  );
  const extraStatuses = Object.entries(statuses);

  const handleResolvedCapabilities = useCallback((supportsVision: boolean) => {
    setModelSupportsVision(supportsVision);
  }, []);

  const executePayload = async (
    submittedDraft: { text: string },
    mode?: "steer" | "followUp",
    submittedFiles: readonly UploadedComposerFile[] = uploadedFiles,
  ) => {
    const trimmed = submittedDraft.text.trim();
    const hasFiles = submittedFiles.length > 0;
    const hasAttachments = attachments.length > 0;
    if ((!trimmed && !hasFiles && !hasAttachments) || disabled || sending) return;

    const compact = trimmed ? parseCompactCommand(trimmed) : { matched: false as const };
    const payloadFiles = submittedFiles.map((item) => item.path);
    const payloadImages = modelSupportsVision
      ? submittedFiles
          .map((item) => item.image)
          .filter((img): img is NonNullable<UploadedComposerFile["image"]> => Boolean(img))
      : [];

    setSending(true);
    try {
      const ok = compact.matched && onCompact
        ? await onCompact(compact.customInstructions)
        : await onSend({
            text: trimmed,
            attachments: [...attachments],
            ...(payloadFiles.length > 0 ? { files: payloadFiles } : {}),
            ...(payloadImages.length > 0 ? { images: payloadImages } : {}),
            ...(mode ? { mode } : {}),
          });
      if (ok) {
        setDraft((current) => (current === submittedDraft ? { text: "" } : current));
        if (submittedFiles.length > 0) {
          const sentIds = new Set(submittedFiles.map((f) => f.id));
          setUploadedFiles((current) => current.filter((f) => !sentIds.has(f.id)));
        }
      }
    } finally {
      setSending(false);
    }
  };

  const submit = (mode?: "steer" | "followUp") => executePayload(draft, mode, uploadedFiles);

  const selectCommand = (command: ResolvedSlashCommand, forcePrefill = false) => {
    setPlusMenuOpen(false);
    if (!forcePrefill && command.mode === "execute") {
      if (sending) return;
      const commandDraft = { text: `/${command.name}` };
      setDraft(commandDraft);
      setMenuDismissed(true);
      void executePayload(commandDraft, isRunning ? "followUp" : undefined, []);
      return;
    }
    setDraft({ text: `/${command.name} ` });
    setMenuDismissed(true);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && filteredCommands.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % filteredCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + filteredCommands.length) % filteredCommands.length);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        selectCommand(filteredCommands[activeIndex] ?? filteredCommands[0], true);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        selectCommand(filteredCommands[activeIndex] ?? filteredCommands[0], false);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuDismissed(true);
        setPlusMenuOpen(false);
        return;
      }
    }

    if (event.key === "Escape" && menuOpen) {
      event.preventDefault();
      setMenuDismissed(true);
      setPlusMenuOpen(false);
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit(isRunning ? "followUp" : undefined);
    }
  };

  const handleUploadFiles = async (files: File[]) => {
    if (!projectId || files.length === 0) return;
    setUploadingCount((n) => n + files.length);
    for (const file of files) {
      try {
        const [{ path }, image] = await Promise.all([
          restApi.uploadFile(projectId, file, { autoRename: true }),
          readImageBase64(file),
        ]);
        const name = path.split("/").at(-1) || file.name;
        useWorkspaceStore.getState().invalidate([path]);
        setUploadedFiles((prev) => [...prev, { id: `up-${uploadedSeq++}`, path, name, image }]);
        useUiRequestStore.getState().pushNotification(`已添加文件 ${name}`, "info");
      } catch (err) {
        const message = err instanceof Error ? err.message : "文件上传失败";
        useUiRequestStore.getState().pushNotification(`${file.name}：${message}`, "error");
      } finally {
        setUploadingCount((n) => Math.max(0, n - 1));
      }
    }
    textareaRef.current?.focus();
  };

  const canSubmit =
    (Boolean(text.trim()) || uploadedFiles.length > 0 || attachments.length > 0) &&
    !disabled &&
    !sending &&
    uploadingCount === 0;
  const ctxPercent = contextUsage?.percent ?? null;

  return (
    <div className="shrink-0 bg-surface px-4 pb-4 pt-2">
      <div className="relative mx-auto max-w-3xl space-y-2">
        {aboveWidgets.length > 0 && (
          <div className="space-y-1">
            {aboveWidgets.map(([key, widget]) => (
              <div
                key={key}
                className="rounded-xl border border-border bg-background/70 px-3 py-1.5 text-[11.5px] text-muted-foreground"
              >
                {widget.lines.join(" · ")}
              </div>
            ))}
          </div>
        )}

        {(queue.steering.length > 0 || queue.followUp.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-background/70 px-3 py-1.5 text-[11.5px]">
            {queue.steering.map((msg, idx) => (
              <Badge key={`steer-${idx}`} variant="warning">
                插话：{msg}
              </Badge>
            ))}
            {queue.followUp.map((msg, idx) => (
              <Badge key={`follow-${idx}`} variant="secondary">
                排队：{msg}
              </Badge>
            ))}
          </div>
        )}

        {/* Upward floating Unified Plus / Slash Command Popover */}
        {menuOpen && (
          <SlashCommandMenu
            commands={filteredCommands}
            activeIndex={activeIndex}
            onHighlight={setActiveIndex}
            onSelect={(cmd) => selectCommand(cmd, false)}
            showUploadAction={plusMenuOpen}
            uploadDisabled={!projectId || uploadingCount > 0}
            onUploadClick={() => {
              setPlusMenuOpen(false);
              fileInputRef.current?.click();
            }}
            onClose={() => setPlusMenuOpen(false)}
          />
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label="上传文件到对话"
          onChange={(e) => {
            const selected = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (selected.length > 0) void handleUploadFiles(selected);
          }}
        />

        {/* Unified Floating Apple Composer Card */}
        <div
          onDragOver={(e) => {
            if (!projectId) return;
            e.preventDefault();
            setDraggingFile(true);
          }}
          onDragLeave={() => setDraggingFile(false)}
          onDrop={(e) => {
            if (!projectId) return;
            e.preventDefault();
            setDraggingFile(false);
            const dropped = Array.from(e.dataTransfer.files);
            if (dropped.length > 0) void handleUploadFiles(dropped);
          }}
          className={cn(
            "rounded-2xl border bg-surface transition-all duration-150 shadow-float",
            draggingFile
              ? "border-primary ring-3 ring-primary/20 bg-accent/30"
              : "border-black/[0.10] focus-within:border-primary/45 focus-within:ring-3 focus-within:ring-primary/12",
            disabled && "opacity-65",
          )}
        >
          {(attachments.length > 0 || uploadedFiles.length > 0 || uploadingCount > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-3">
              {attachments.map((assetId) => (
                <Badge key={assetId} variant="default" className="gap-1 pl-2.5 pr-1 font-mono text-[11.5px]">
                  @{assetId}
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      aria-label={`移除引用 ${assetId}`}
                      onClick={() => onRemoveAttachment(assetId)}
                      className="rounded-full p-0.5 hover:bg-primary/15 cursor-pointer"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                </Badge>
              ))}

              {uploadedFiles.map((item) => (
                <Badge
                  key={item.id}
                  variant="secondary"
                  className="max-w-[220px] gap-1.5 pl-2 pr-1 text-[11.5px]"
                  title={item.path}
                >
                  {item.image ? (
                    <FileImage className="h-3 w-3 shrink-0 text-primary" />
                  ) : (
                    <FileIcon className="h-3 w-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">{item.name}</span>
                  <button
                    type="button"
                    aria-label={`移除文件 ${item.name}`}
                    onClick={() =>
                      setUploadedFiles((prev) => prev.filter((file) => file.id !== item.id))
                    }
                    className="rounded-full p-0.5 hover:bg-black/[0.08] cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </Badge>
              ))}

              {uploadingCount > 0 && (
                <Badge variant="outline" className="gap-1.5 text-[11px] text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin text-primary" />
                  正在上传 {uploadingCount} 个文件…
                </Badge>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => {
              setDraft({ text: e.target.value });
              setMenuDismissed(false);
              if (plusMenuOpen && e.target.value.startsWith("/")) {
                setPlusMenuOpen(false);
              }
            }}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            rows={2}
            placeholder={
              disabled
                ? "请先新建或选择一个对话…"
                : isRunning
                  ? "运行中可随时插话或排队，Enter 默认排队…"
                  : "输入遥感分析指令，输入 / 呼出快捷命令…"
            }
            className="block max-h-[180px] min-h-[52px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[14px] leading-relaxed text-foreground placeholder:text-subtle-foreground focus:outline-none disabled:cursor-not-allowed"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
            {/* Left subtle meta, plus trigger & model picker */}
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                disabled={disabled}
                aria-label="上传文件与快捷命令"
                aria-expanded={plusMenuOpen}
                title="上传文件与快捷命令"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPlusMenuOpen((prev) => !prev);
                  setMenuDismissed(false);
                }}
                className={cn(
                  "flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground disabled:opacity-40 cursor-pointer",
                  plusMenuOpen && "bg-accent text-primary",
                )}
              >
                <Plus className="h-4 w-4" />
              </button>

              <ModelPickerPopover
                disabled={disabled}
                currentModel={currentModel}
                thinkingLevel={thinkingLevel}
                availableThinkingLevels={availableThinkingLevels}
                onSelectModel={(provider, modelId) =>
                  onSelectModel ? onSelectModel(provider, modelId) : false
                }
                onSelectThinkingLevel={(level) =>
                  onSelectThinkingLevel ? onSelectThinkingLevel(level) : false
                }
                onManageModels={() => openSettings("model")}
                onResolvedModelCapabilities={handleResolvedCapabilities}
              />

              {ctxPercent !== null && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    setDraft({ text: "/compact " });
                    setMenuDismissed(true);
                    setPlusMenuOpen(false);
                    textareaRef.current?.focus();
                  }}
                  title={`上下文已用 ${ctxPercent.toFixed(0)}%，点击填入 /compact 压缩`}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11.5px] tabular-nums transition-colors hover:bg-black/[0.05] cursor-pointer",
                    ctxPercent >= 75 ? "text-amber-700 font-medium" : "text-subtle-foreground",
                  )}
                >
                  <ContextRing percent={ctxPercent} />
                  <span>{ctxPercent.toFixed(0)}%</span>
                </button>
              )}

              {extraStatuses.map(([key, label]) => (
                <Badge key={key} variant="default" className="text-[10.5px]">
                  {label}
                </Badge>
              ))}
            </div>

            {/* Right action controls: permission mode + send/run actions */}
            <div className="flex items-center gap-1.5">
              <PermissionModeButton
                mode={permissionMode}
                disabled={disabled}
                onChange={(nextMode) =>
                  onSelectPermissionMode ? onSelectPermissionMode(nextMode) : false
                }
              />

              {isRunning ? (
                <>
                  <Button
                    variant="outline"
                    size="xs"
                    className="rounded-full"
                    disabled={!canSubmit}
                    onClick={() => void submit("steer")}
                    title="在当前步骤完成后立即插入引导"
                  >
                    <Zap className="h-3 w-3 text-amber-600" />
                    插话
                  </Button>
                  <Button
                    variant="secondary"
                    size="xs"
                    className="rounded-full"
                    disabled={!canSubmit}
                    onClick={() => void submit("followUp")}
                    title="等待当前回复结束后执行"
                  >
                    <ListPlus className="h-3 w-3" />
                    排队
                  </Button>
                  <button
                    type="button"
                    aria-label="中止"
                    title="停止生成"
                    onClick={onAbort}
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-foreground text-surface shadow-xs transition-transform hover:opacity-90 active:scale-95 cursor-pointer"
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  aria-label="发送"
                  disabled={!canSubmit}
                  onClick={() => void submit()}
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-full transition-all duration-150 cursor-pointer",
                    canSubmit
                      ? "bg-primary text-primary-foreground shadow-xs hover:bg-[#094d60] active:scale-95"
                      : "bg-black/[0.07] text-subtle-foreground cursor-not-allowed",
                  )}
                >
                  <ArrowUp className="h-4 w-4 stroke-[2.25]" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

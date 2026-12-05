import type { ContextUsage, PermissionMode, SlashCommandItem, ThinkingLevel } from "@rspi/protocol";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  ViewTransition,
} from "react";
import { BACKDROP_CONFIG } from "@/backdrop/config";
import { emitBackdropRipple } from "@/backdrop/use-backdrop-bridge";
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
} from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { cn } from "@/lib/utils";
import { restApi } from "@/protocol/rest";
import { useChatStore } from "@/stores/chat-store";
import { useLayoutStore } from "@/stores/layout-store";
import type { SendPromptInput } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { ModelPickerPopover } from "./model-picker-popover";
import { PermissionModeButton } from "./permission-mode-button";
import { ProjectReferenceDialog } from "./project-reference-dialog";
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
  variant?: "docked" | "floating";
  isRunning: boolean;
  isDormant?: boolean;
  disabled: boolean;
  projectId?: string | null;
  sessionId?: string | null;
  draftSessionId?: string | null;
  focusTrigger?: number;
  currentModel?: { provider: string; modelId: string } | null;
  thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: readonly ThinkingLevel[];
  permissionMode?: PermissionMode;
  contextUsage?: ContextUsage;
  slashCommands?: readonly SlashCommandItem[];
  attachments?: string[];
  onRemoveAttachment?: (assetId: string) => void;
  onReferenceAsset?: (assetId: string) => void;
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
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90 shrink-0" aria-hidden="true">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="2" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke="currentColor"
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
  variant = "docked",
  isRunning,
  disabled,
  projectId,
  sessionId,
  draftSessionId,
  focusTrigger,
  currentModel,
  thinkingLevel,
  availableThinkingLevels,
  permissionMode = "default",
  contextUsage,
  slashCommands = [],
  attachments = [],
  onRemoveAttachment,
  onReferenceAsset,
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
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [draggingFile, setDraggingFile] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedComposerFile[]>([]);
  const [modelSupportsVision, setModelSupportsVision] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLElement | null>(null);

  const queue = useChatStore((s) => s.queue);
  const editorPrefill = useUiRequestStore((s) => s.editorPrefill);
  const consumeEditorPrefill = useUiRequestStore((s) => s.consumeEditorPrefill);
  const widgets = useUiRequestStore((s) => s.widgets);
  const statuses = useUiRequestStore((s) => s.statuses);
  const openSettings = useLayoutStore((s) => s.openSettings);

  const prevTargetRef = useRef({ projectId, sessionId });
  const targetRevision = useRef(0);
  useEffect(() => {
    const prev = prevTargetRef.current;
    prevTargetRef.current = { projectId, sessionId };
    if (prev.projectId === projectId && prev.sessionId === sessionId) return;
    setPlusMenuOpen(false);
    setReferenceOpen(false);
    // 从草稿态 (null) 首次落盘为真实会话时，保留上传文件，交由发送成功回调清理
    if (prev.projectId === projectId && prev.sessionId === null && sessionId === draftSessionId) {
      return;
    }
    targetRevision.current++;
    setDraft({ text: "" });
    setMenuDismissed(false);
    setSending(false);
    setUploadingCount(0);
    setUploadedFiles([]);
  }, [projectId, sessionId, draftSessionId]);

  useEffect(() => {
    if (!focusTrigger || disabled) return;
    textareaRef.current?.focus();
  }, [focusTrigger, disabled]);

  useEffect(() => {
    if (!editorPrefill || disabled) return;
    setDraft({ text: editorPrefill.text });
    setMenuDismissed(true);
    setPlusMenuOpen(false);
    consumeEditorPrefill();
  }, [editorPrefill, consumeEditorPrefill, disabled]);

  const fileReference = useWorkspaceStore((s) => s.fileReference);
  useEffect(() => {
    if (!fileReference || disabled) return;
    const reference = JSON.stringify(fileReference.path);
    setDraft((current) => ({
      text: current.text ? current.text.trimEnd() + " " + reference : reference,
    }));
    useWorkspaceStore.setState({ fileReference: null });
    textareaRef.current?.focus();
  }, [fileReference, disabled]);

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
    if ((!trimmed && !hasFiles && !hasAttachments) || disabled || sending || uploadingCount > 0) return;

    const revision = targetRevision.current;
    const compact = trimmed ? parseCompactCommand(trimmed) : { matched: false as const };
    const payloadFiles = submittedFiles.map((item) => item.path);
    const payloadImages = modelSupportsVision
      ? submittedFiles
          .map((item) => item.image)
          .filter((img): img is NonNullable<UploadedComposerFile["image"]> => Boolean(img))
      : [];

    // 欢迎态发送首条消息时，从输入框中心向粒子海荡开一圈涟漪
    if (!sessionId && boxRef.current) {
      const rect = boxRef.current.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        emitBackdropRipple(
          rect.left + rect.width * 0.5,
          rect.top + rect.height * 0.5,
          BACKDROP_CONFIG.rippleClickAmp,
        );
      }
    }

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
      if (ok && revision === targetRevision.current) {
        setDraft((current) => (current === submittedDraft ? { text: "" } : current));
        if (submittedFiles.length > 0) {
          const sentIds = new Set(submittedFiles.map((f) => f.id));
          setUploadedFiles((current) => current.filter((f) => !sentIds.has(f.id)));
        }
      }
    } finally {
      if (revision === targetRevision.current) setSending(false);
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

    if (menuOpen && filteredCommands.length === 0 && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      return;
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
    const revision = targetRevision.current;
    setUploadingCount((n) => n + files.length);
    for (const file of files) {
      if (revision !== targetRevision.current) break;
      try {
        const [{ path }, image] = await Promise.all([
          restApi.uploadFile(projectId, file, { autoRename: true }),
          readImageBase64(file),
        ]);
        if (revision !== targetRevision.current) break;
        const name = path.split("/").at(-1) || file.name;
        useWorkspaceStore.getState().invalidate([path]);
        setUploadedFiles((prev) => [...prev, { id: `up-${uploadedSeq++}`, path, name, image }]);
        useUiRequestStore.getState().pushNotification(`已添加文件 ${name}`, "info");
      } catch (err) {
        if (revision !== targetRevision.current) break;
        const message = err instanceof Error ? err.message : "文件上传失败";
        useUiRequestStore.getState().pushNotification(`${file.name}：${message}`, "error");
      } finally {
        if (revision === targetRevision.current) setUploadingCount((n) => Math.max(0, n - 1));
      }
    }
    if (revision === targetRevision.current) textareaRef.current?.focus();
  };

  const canSubmit =
    (Boolean(text.trim()) || uploadedFiles.length > 0 || attachments.length > 0) &&
    !disabled &&
    !sending &&
    uploadingCount === 0;
  const ctxPercent = contextUsage?.percent ?? null;
  const hasQueue = queue.steering.length > 0 || queue.followUp.length > 0;

  return (
    <div className={cn("shrink-0", variant === "docked" ? "px-8 pb-6 pt-2" : "pointer-events-auto w-full")}>
      <div className={cn("relative mx-auto flex flex-col gap-2", variant === "docked" && "max-w-[720px]")}>
        {aboveWidgets.length > 0 && (
          <div className="flex flex-col gap-1 px-5">
            {aboveWidgets.map(([key, widget]) => (
              <p key={key} className="truncate text-sm text-muted-foreground">
                {widget.lines.join(" · ")}
              </p>
            ))}
          </div>
        )}

        {hasQueue && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 text-sm text-muted-foreground">
            {queue.steering.map((msg, idx) => (
              <span key={`steer-${idx}`} className="min-w-0 truncate">
                插话：{msg}
              </span>
            ))}
            {queue.followUp.map((msg, idx) => (
              <span key={`follow-${idx}`} className="min-w-0 truncate">
                排队：{msg}
              </span>
            ))}
          </div>
        )}

        {projectId && onReferenceAsset && (
          <ProjectReferenceDialog
            key={projectId}
            projectId={projectId}
            open={referenceOpen}
            onOpenChange={setReferenceOpen}
            onReferenceAsset={onReferenceAsset}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              textareaRef.current?.focus();
            }}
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

        <ViewTransition name="composer">
          <GlassPanel
            ref={boxRef}
            strength="strong"
            onDragOver={(e) => {
              if (disabled || !projectId) return;
              e.preventDefault();
              setDraggingFile(true);
            }}
            onDragLeave={() => setDraggingFile(false)}
            onDrop={(e) => {
              if (disabled || !projectId) return;
              e.preventDefault();
              setDraggingFile(false);
              const dropped = Array.from(e.dataTransfer.files);
              if (dropped.length > 0) void handleUploadFiles(dropped);
            }}
            className={cn(
              "rounded-3xl transition-[box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] focus-within:ring-1 focus-within:ring-primary/50 focus-within:shadow-glow",
              draggingFile && "ring-2 ring-primary/60",
            )}
          >
          {(attachments.length > 0 || uploadedFiles.length > 0 || uploadingCount > 0) && (
            <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
              {attachments.map((assetId) => (
                <Badge key={assetId} variant="outline" className="pr-1">
                  @{assetId}
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      aria-label={`移除引用 ${assetId}`}
                      onClick={() => onRemoveAttachment(assetId)}
                      className="flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
                    >
                      <X />
                    </button>
                  )}
                </Badge>
              ))}

              {uploadedFiles.map((item) => (
                <Badge key={item.id} variant="outline" className="max-w-[240px] pl-1 pr-1" title={item.path}>
                  {item.image ? (
                    <FileImage className="text-muted-foreground" />
                  ) : (
                    <FileIcon className="text-muted-foreground" />
                  )}
                  <span className="truncate">{item.name}</span>
                  <button
                    type="button"
                    aria-label={`移除文件 ${item.name}`}
                    onClick={() => setUploadedFiles((prev) => prev.filter((file) => file.id !== item.id))}
                    className="flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
                  >
                    <X />
                  </button>
                </Badge>
              ))}

              {uploadingCount > 0 && (
                <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
                  <Loader2 className="animate-spin" />
                  正在上传 {uploadingCount} 个文件
                </span>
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
            placeholder={disabled ? "请先添加或选择一个项目" : isRunning ? "插话或排队" : "输入遥感分析指令"}
            className="block max-h-[180px] min-h-[56px] w-full resize-none bg-transparent px-5 pb-2 pt-4 text-base leading-relaxed text-foreground placeholder:text-placeholder focus:outline-none disabled:cursor-not-allowed"
          />

          <div className="@container/model-menu relative flex items-center justify-between gap-2 px-3 pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={onReferenceAsset ? "添加附件与快捷命令" : "上传文件与快捷命令"}
                aria-expanded={plusMenuOpen}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setPlusMenuOpen((prev) => !prev);
                  setMenuDismissed(false);
                }}
                className={cn(plusMenuOpen && "bg-fill text-foreground")}
              >
                <Plus />
              </Button>

              <ModelPickerPopover
                disabled={disabled}
                currentModel={currentModel}
                thinkingLevel={thinkingLevel}
                availableThinkingLevels={availableThinkingLevels}
                onSelectModel={(provider, modelId) => (onSelectModel ? onSelectModel(provider, modelId) : false)}
                onSelectThinkingLevel={(level) => (onSelectThinkingLevel ? onSelectThinkingLevel(level) : false)}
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
                  title={`上下文 ${ctxPercent.toFixed(0)}%`}
                  className={cn(
                    "inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm tabular-nums transition-colors hover:bg-fill cursor-pointer disabled:cursor-not-allowed disabled:opacity-40",
                    ctxPercent >= 75 ? "text-primary" : "text-muted-foreground",
                  )}
                >
                  <ContextRing percent={ctxPercent} />
                  <span>{ctxPercent.toFixed(0)}%</span>
                </button>
              )}

              {extraStatuses.map(([key, label]) => (
                <Badge key={key} variant="secondary" className="truncate">
                  {label}
                </Badge>
              ))}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <PermissionModeButton
                mode={permissionMode}
                disabled={disabled}
                onChange={(nextMode) => (onSelectPermissionMode ? onSelectPermissionMode(nextMode) : false)}
              />

              {isRunning ? (
                <>
                  {canSubmit && (
                    <div className="flex items-center gap-1">
                      <Button variant="ghost" size="xs" onClick={() => void submit("steer")}>
                        <Zap />
                        插话
                      </Button>
                      <Button variant="ghost" size="xs" onClick={() => void submit("followUp")}>
                        <ListPlus />
                        排队
                      </Button>
                    </div>
                  )}
                  <button
                    type="button"
                    aria-label="中止"
                    onClick={onAbort}
                    className="flex size-10 items-center justify-center rounded-full bg-foreground text-surface-solid transition-opacity hover:opacity-90 active:scale-95 cursor-pointer"
                  >
                    <Square />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  aria-label="发送"
                  disabled={!canSubmit}
                  onClick={() => void submit()}
                  className={cn(
                    "flex size-10 items-center justify-center rounded-full transition-[background-color,color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
                    canSubmit
                      ? "bg-primary text-primary-foreground hover:bg-primary-hover hover:shadow-glow active:scale-95 cursor-pointer"
                      : "bg-fill text-muted-foreground cursor-not-allowed",
                  )}
                >
                  <ArrowUp />
                </button>
              )}
            </div>
          </div>
          </GlassPanel>
        </ViewTransition>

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
            onReferenceClick={onReferenceAsset ? () => {
              setPlusMenuOpen(false);
              setReferenceOpen(true);
            } : undefined}
            onClose={() => setPlusMenuOpen(false)}
          />
        )}
      </div>
    </div>
  );
}

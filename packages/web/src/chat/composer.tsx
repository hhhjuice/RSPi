import type { ContextUsage, PermissionMode, SlashCommandItem, ThinkingLevel } from "@rspi/protocol";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, File as FileIcon, FileImage, ListPlus, Loader2, Plus, Square, X, Zap } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { usePopoverPresence } from "@/hooks/use-popover-presence";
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
import { extractSlashQuery, filterSlashCommands, mergeSlashCommands, parseCompactCommand, type ResolvedSlashCommand } from "./slash-commands";

interface UploadedFile { id: string; path: string; name: string; image?: { type: "image"; data: string; mimeType: string }; }
let uploadSeq = 1;

function readImageBase64(file: File): Promise<UploadedFile["image"]> {
  if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type) || file.size > 10 * 1024 * 1024) return Promise.resolve(undefined);
  return new Promise((res) => {
    const r = new FileReader();
    r.onload = () => { const s = typeof r.result === "string" ? r.result : "", i = s.indexOf(","); res(i >= 0 ? { type: "image", data: s.slice(i + 1), mimeType: file.type } : undefined); };
    r.onerror = () => res(undefined);
    r.readAsDataURL(file);
  });
}

function ContextRing({ percent }: { percent: number }) {
  const c = 2 * Math.PI * 5.5;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="-rotate-90 shrink-0" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="2" />
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(100, percent)) / 100)} />
    </svg>
  );
}

export interface ComposerProps {
  variant?: "docked" | "floating"; isRunning: boolean; isDormant?: boolean; disabled: boolean;
  projectId?: string | null; sessionId?: string | null; draftSessionId?: string | null; focusTrigger?: number;
  currentModel?: { provider: string; modelId: string } | null; thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: readonly ThinkingLevel[]; permissionMode?: PermissionMode;
  contextUsage?: ContextUsage; slashCommands?: readonly SlashCommandItem[]; allowReferenceFiles?: boolean;
  onSelectModel?: (provider: string, modelId: string) => Promise<boolean> | boolean;
  onSelectThinkingLevel?: (level: ThinkingLevel) => Promise<boolean> | boolean;
  onSelectPermissionMode?: (mode: PermissionMode) => Promise<boolean> | boolean;
  onSend: (input: SendPromptInput) => Promise<boolean> | boolean;
  onCompact?: (customInstructions?: string) => Promise<boolean> | boolean;
  onAbort: () => void;
}

function useComposerPosition(variant: ComposerProps["variant"]) {
  const panel = useRef<HTMLElement>(null);
  const origin = useRef<DOMRect | null>(null);
  useLayoutEffect(() => {
    const el = panel.current!;
    if (!el || !window.ResizeObserver) return;
    if (variant === "floating") {
      const measure = () => { origin.current = el.getBoundingClientRect(); };
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      window.addEventListener("resize", measure);
      return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
    }
    const from = origin.current;
    origin.current = null;
    if (!from || !el.offsetWidth || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const to = el.getBoundingClientRect();
    const dx = from.left - to.left + (from.width - to.width) / 2;
    const dy = from.top - to.top + (from.height - to.height) / 2;
    const flight = el.animate?.([
      { transform: `translate(${dx}px, ${dy}px) scaleX(${from.width / to.width})` },
      { transform: "none" },
    ], { duration: 500, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    return () => flight?.cancel();
  }, [variant]);
  return panel;
}

export function Composer({
  variant = "docked", isRunning, disabled, projectId, sessionId, draftSessionId, focusTrigger,
  currentModel, thinkingLevel, availableThinkingLevels, permissionMode = "default", contextUsage,
  slashCommands = [], allowReferenceFiles = false, onSelectModel, onSelectThinkingLevel, onSelectPermissionMode, onSend, onCompact, onAbort,
}: ComposerProps) {
  const [draft, setDraft] = useState({ text: "" }), { text } = draft;
  const [sending, setSending] = useState(false), [dismissed, setDismissed] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false), [refOpen, setRefOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0), [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(0), [files, setFiles] = useState<UploadedFile[]>([]), [visionOk, setVisionOk] = useState(false);
  const panel = useComposerPosition(variant);
  const textareaRef = useRef<HTMLTextAreaElement>(null), fileInputRef = useRef<HTMLInputElement>(null);
  const prevTargetRef = useRef({ projectId, sessionId }), targetRev = useRef(0);

  const queue = useChatStore((s) => s.queue), editorPrefill = useUiRequestStore((s) => s.editorPrefill);
  const consumePrefill = useUiRequestStore((s) => s.consumeEditorPrefill), widgets = useUiRequestStore((s) => s.widgets);
  const statuses = useUiRequestStore((s) => s.statuses), fileRef = useWorkspaceStore((s) => s.fileReference);

  useEffect(() => {
    const prev = prevTargetRef.current; prevTargetRef.current = { projectId, sessionId };
    if (prev.projectId === projectId && prev.sessionId === sessionId) return;
    setPlusOpen(false); setRefOpen(false);
    if (prev.projectId === projectId && prev.sessionId === null && sessionId === draftSessionId) return;
    targetRev.current++; setDraft({ text: "" }); setDismissed(false); setSending(false); setUploading(0); setFiles([]);
  }, [projectId, sessionId, draftSessionId]);

  useEffect(() => { if (focusTrigger && !disabled) textareaRef.current?.focus(); }, [focusTrigger, disabled]);
  useEffect(() => { if (editorPrefill && !disabled) { setDraft({ text: editorPrefill.text }); setDismissed(true); setPlusOpen(false); consumePrefill(); } }, [editorPrefill, consumePrefill, disabled]);
  useEffect(() => {
    if (!fileRef || disabled) return;
    const refText = JSON.stringify(fileRef.path);
    setDraft((c) => ({ text: c.text ? `${c.text.trimEnd()} ${refText}` : refText }));
    useWorkspaceStore.setState({ fileReference: null }); textareaRef.current?.focus();
  }, [fileRef, disabled]);
  useEffect(() => { const el = textareaRef.current; if (el) { el.style.height = "auto"; el.style.height = `${Math.min(el.scrollHeight, 180)}px`; } }, [text]);

  const allCommands = useMemo(() => mergeSlashCommands(slashCommands), [slashCommands]);
  const slashQuery = extractSlashQuery(text), slashOpen = !disabled && slashQuery !== null && !dismissed, menuOpen = !disabled && (plusOpen || slashOpen);
  const menu = usePopoverPresence(menuOpen);
  const filtered = useMemo(() => (slashOpen && slashQuery !== null ? filterSlashCommands(allCommands, slashQuery) : allCommands), [allCommands, slashOpen, slashQuery]);
  useEffect(() => setActiveIdx(0), [slashQuery, plusOpen]);
  const handleCaps = useCallback((v: boolean) => setVisionOk(v), []);

  const executePayload = async (submittedDraft: { text: string }, mode?: "steer" | "followUp", submittedFiles: readonly UploadedFile[] = files) => {
    const trimmed = submittedDraft.text.trim();
    if ((!trimmed && !submittedFiles.length) || disabled || sending || uploading > 0) return;
    const rev = targetRev.current, compact = trimmed ? parseCompactCommand(trimmed) : { matched: false as const };
    const pFiles = submittedFiles.map((f) => f.path), pImgs = visionOk ? submittedFiles.map((f) => f.image).filter((x): x is NonNullable<UploadedFile["image"]> => Boolean(x)) : [];
    setSending(true);
    try {
      const ok = compact.matched && onCompact ? await onCompact(compact.customInstructions) : await onSend({ text: trimmed, ...(pFiles.length ? { files: pFiles } : {}), ...(pImgs.length ? { images: pImgs } : {}), ...(mode ? { mode } : {}) });
      if (ok && rev === targetRev.current) {
        setDraft((c) => (c === submittedDraft ? { text: "" } : c));
        if (submittedFiles.length) { const sent = new Set(submittedFiles.map((f) => f.id)); setFiles((c) => c.filter((f) => !sent.has(f.id))); }
      }
    } finally { if (rev === targetRev.current) setSending(false); }
  };

  const selectCommand = (cmd: ResolvedSlashCommand, prefill = false) => {
    setPlusOpen(false);
    if (!prefill && cmd.mode === "execute") {
      if (sending) return;
      const d = { text: `/${cmd.name}` }; setDraft(d); setDismissed(true);
      void executePayload(d, isRunning ? "followUp" : undefined, []); return;
    }
    setDraft({ text: `/${cmd.name} ` }); setDismissed(true);
    requestAnimationFrame(() => { const el = textareaRef.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const enter = e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
    if (menuOpen) {
      if (e.key === "Escape") { e.preventDefault(); setDismissed(true); setPlusOpen(false); return; }
      if (filtered.length > 0) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setActiveIdx((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length); return; }
        if (e.key === "Tab" || enter) { e.preventDefault(); selectCommand(filtered[activeIdx] ?? filtered[0], e.key === "Tab"); return; }
      } else if (enter) { e.preventDefault(); return; }
    }
    if (enter) { e.preventDefault(); void executePayload(draft, isRunning ? "followUp" : undefined, files); }
  };

  const handleUpload = async (picked: File[]) => {
    if (!projectId || !picked.length) return;
    const rev = targetRev.current; setUploading((n) => n + picked.length);
    for (const file of picked) {
      if (rev !== targetRev.current) break;
      try {
        const [{ path }, image] = await Promise.all([restApi.uploadFile(projectId, file, { autoRename: true }), readImageBase64(file)]);
        if (rev !== targetRev.current) break;
        const name = path.split("/").at(-1) || file.name;
        useWorkspaceStore.getState().invalidate([path]);
        setFiles((p) => [...p, { id: `up-${uploadSeq++}`, path, name, image }]);
        useUiRequestStore.getState().pushNotification(`已添加文件 ${name}`, "info");
      } catch (err) {
        if (rev !== targetRev.current) break;
        useUiRequestStore.getState().pushNotification(`${file.name}：${err instanceof Error ? err.message : "文件上传失败"}`, "error");
      } finally { if (rev === targetRev.current) setUploading((n) => Math.max(0, n - 1)); }
    }
    if (rev === targetRev.current) textareaRef.current?.focus();
  };

  const canSubmit = (Boolean(text.trim()) || files.length > 0) && !disabled && !sending && uploading === 0;
  const ctxPct = contextUsage?.percent ?? null, aboveWidgets = Object.entries(widgets).filter(([, w]) => w.placement !== "belowEditor");

  return (
    <div className={cn("shrink-0", variant === "docked" ? "composer-docked px-6 pb-6 pt-2" : "composer-welcome pointer-events-auto w-full")}>
      <div className={cn("relative mx-auto flex flex-col gap-2", variant === "docked" && "max-w-[720px]")}>
        {aboveWidgets.length > 0 && <div className="flex flex-col gap-1 px-5">{aboveWidgets.map(([k, w]) => <p key={k} className="truncate text-sm text-muted-foreground">{w.lines.join(" · ")}</p>)}</div>}
        {(queue.steering.length > 0 || queue.followUp.length > 0) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 text-sm text-muted-foreground">
            {queue.steering.map((m, i) => <span key={`s-${i}`} className="min-w-0 truncate">插话：{m}</span>)}
            {queue.followUp.map((m, i) => <span key={`f-${i}`} className="min-w-0 truncate">排队：{m}</span>)}
          </div>
        )}
        {projectId && allowReferenceFiles && <ProjectReferenceDialog key={projectId} projectId={projectId} open={refOpen} onOpenChange={setRefOpen} onCloseAutoFocus={(e) => { e.preventDefault(); textareaRef.current?.focus(); }} />}
        <input ref={fileInputRef} type="file" multiple hidden aria-label="上传文件到对话" onChange={(e) => { const list = Array.from(e.target.files ?? []); e.target.value = ""; if (list.length) void handleUpload(list); }} />

        <GlassPanel strength="strong" ref={panel}
          onPointerMove={(event) => {
            if (event.pointerType === "touch" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
            const el = event.currentTarget, box = el.getBoundingClientRect();
            el.style.setProperty("--light-x", (event.clientX - box.left) + "px");
            el.style.setProperty("--light-y", (event.clientY - box.top) + "px");
          }}
          onDragOver={(e) => { if (!disabled && projectId) { e.preventDefault(); setDragging(true); } }} onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false); }}
          onDrop={(e) => { if (!disabled && projectId) { e.preventDefault(); setDragging(false); void handleUpload(Array.from(e.dataTransfer.files)); } }}
          className={cn("command-bar rounded-3xl", dragging && "dragging")}>
          {(files.length > 0 || uploading > 0) && (
            <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
              {files.map((item) => (
                <Badge key={item.id} variant="outline" className="max-w-[240px] pl-1 pr-1" title={item.path}>
                  {item.image ? <FileImage className="text-muted-foreground" /> : <FileIcon className="text-muted-foreground" />}
                  <span className="truncate">{item.name}</span>
                  <button type="button" aria-label={`移除文件 ${item.name}`} onClick={() => setFiles((p) => p.filter((x) => x.id !== item.id))} className="flex items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground cursor-pointer"><X /></button>
                </Badge>
              ))}
              {uploading > 0 && <span className="inline-flex items-center gap-1 text-sm text-muted-foreground"><Loader2 className="animate-spin" />正在上传 {uploading} 个文件</span>}
            </div>
          )}
          <textarea ref={textareaRef} value={text} disabled={disabled} rows={2} onKeyDown={handleKeyDown}
            onChange={(e) => { setDraft({ text: e.target.value }); setDismissed(false); if (plusOpen && e.target.value.startsWith("/")) setPlusOpen(false); }}
            placeholder={disabled ? "请先添加或选择一个项目" : isRunning ? "插话或排队" : "输入遥感分析指令"}
            className="block max-h-[180px] min-h-[48px] w-full resize-none bg-transparent px-5 pb-2 pt-3 text-[14px] leading-relaxed text-foreground placeholder:text-placeholder focus:outline-none disabled:cursor-not-allowed" />
          <div className="command-tools @container/model-menu relative flex items-center justify-between gap-2 px-3 pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <Button variant="ghost" size="icon-sm" disabled={disabled} aria-label={allowReferenceFiles ? "引用文件与快捷命令" : "上传文件与快捷命令"} aria-expanded={plusOpen}
                onMouseDown={(e) => e.preventDefault()} onClick={() => { setPlusOpen((p) => !p); setDismissed(false); }} className={cn(plusOpen && "bg-fill text-foreground")}><Plus /></Button>
              <ModelPickerPopover disabled={disabled} currentModel={currentModel} thinkingLevel={thinkingLevel} availableThinkingLevels={availableThinkingLevels}
                onSelectModel={(p, m) => (onSelectModel ? onSelectModel(p, m) : false)} onSelectThinkingLevel={(l) => (onSelectThinkingLevel ? onSelectThinkingLevel(l) : false)}
                onManageModels={() => useLayoutStore.getState().openSettings("model")} onResolvedModelCapabilities={handleCaps} />
              {ctxPct !== null && (
                <button type="button" disabled={disabled} title={`上下文 ${ctxPct.toFixed(0)}%`} onClick={() => { setDraft({ text: "/compact " }); setDismissed(true); setPlusOpen(false); textareaRef.current?.focus(); }}
                  className={cn("inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm tabular-nums transition-colors hover:bg-fill cursor-pointer disabled:cursor-not-allowed disabled:opacity-40", ctxPct >= 75 ? "font-medium text-foreground" : "text-muted-foreground")}>
                  <ContextRing percent={ctxPct} /><span>{ctxPct.toFixed(0)}%</span>
                </button>
              )}
              {Object.entries(statuses).map(([k, label]) => <Badge key={k} variant="secondary" className="truncate">{label}</Badge>)}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <PermissionModeButton mode={permissionMode} disabled={disabled} onChange={(m) => (onSelectPermissionMode ? onSelectPermissionMode(m) : false)} />
              {isRunning && canSubmit && (
                <div className="queue-actions flex items-center gap-1">
                  <Button variant="ghost" size="xs" onClick={() => void executePayload(draft, "steer", files)}><Zap />插话</Button>
                  <Button variant="ghost" size="xs" onClick={() => void executePayload(draft, "followUp", files)}><ListPlus />排队</Button>
                </div>
              )}
              <button type="button" aria-label={isRunning ? "中止" : "发送"} disabled={!isRunning && !canSubmit}
                onClick={isRunning ? onAbort : () => void executePayload(draft, undefined, files)}
                data-running={isRunning} className="send-control pressable relative flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-surface-solid disabled:cursor-not-allowed disabled:bg-fill disabled:text-muted-foreground">
                <ArrowUp /><Square />
              </button>
            </div>
          </div>
        </GlassPanel>

        {menu.present && (
          <SlashCommandMenu closing={!menuOpen} commands={filtered} activeIndex={activeIdx} onHighlight={setActiveIdx} onSelect={(c) => selectCommand(c, false)}
            showUploadAction={plusOpen} uploadDisabled={!projectId || uploading > 0} onUploadClick={() => { setPlusOpen(false); fileInputRef.current?.click(); }}
            onReferenceClick={allowReferenceFiles && projectId ? () => { setPlusOpen(false); setRefOpen(true); } : undefined} onClose={() => setPlusOpen(false)} />
        )}
      </div>
    </div>
  );
}

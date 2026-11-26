import {
  CornerDownLeft,
  ListPlus,
  Send,
  Square,
  X,
  Zap,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useChatStore } from "@/stores/chat-store";
import type { SendPromptInput } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

import { useWorkspaceStore } from "@/stores/workspace-store";

export interface ComposerProps {
  isRunning: boolean;
  isDormant: boolean;
  disabled: boolean;
  attachments?: string[];
  onRemoveAttachment?: (assetId: string) => void;
  onSend: (input: SendPromptInput) => Promise<boolean> | boolean;
  onAbort: () => void;
}

export function Composer({
  isRunning,
  isDormant,
  disabled,
  attachments = [],
  onRemoveAttachment,
  onSend,
  onAbort,
}: ComposerProps) {
  const [draft, setDraft] = useState({ text: "" });
  const { text } = draft;
  const [sending, setSending] = useState(false);

  const queue = useChatStore((s) => s.queue);
  const editorPrefill = useUiRequestStore((s) => s.editorPrefill);
  const consumeEditorPrefill = useUiRequestStore((s) => s.consumeEditorPrefill);
  const widgets = useUiRequestStore((s) => s.widgets);

  useEffect(() => {
    if (!editorPrefill) return;
    setDraft({ text: editorPrefill.text });
    consumeEditorPrefill();
  }, [editorPrefill, consumeEditorPrefill]);

  const fileReference = useWorkspaceStore(s => s.fileReference);
  useEffect(() => {
    if (!fileReference) return;
    const reference = JSON.stringify(fileReference.path);
    setDraft(current => ({ text: current.text ? current.text.trimEnd() + " " + reference : reference }));
    useWorkspaceStore.setState({ fileReference: null });
  }, [fileReference]);

  const aboveWidgets = Object.entries(widgets).filter(
    ([, widget]) => widget.placement !== "belowEditor",
  );

  const submit = async (mode?: "steer" | "followUp") => {
    const trimmed = text.trim();
    if (!trimmed || disabled || sending) return;
    setSending(true);
    try {
      const ok = await onSend({
        text: trimmed,
        attachments: [...attachments],
        ...(mode ? { mode } : {}),
      });
      if (ok) setDraft((current) => current === draft ? { text: "" } : current);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit(isRunning ? "followUp" : undefined);
    }
  };

  const insertCommand = (command: string) => {
    setDraft(({ text }) => ({ text: text.trim() ? text.trimEnd() + "\n" + command : command }));
  };

  const canSubmit = Boolean(text.trim()) && !disabled && !sending;

  return (
    <div className="border-t border-border bg-surface px-4 py-3">
      <div className="mx-auto max-w-3xl space-y-2">
        {aboveWidgets.length > 0 && (
          <div className="space-y-1">
            {aboveWidgets.map(([key, widget]) => (
              <div
                key={key}
                className="rounded border border-border bg-surface-subtle px-2.5 py-1 font-mono text-[11px] text-muted-foreground"
              >
                {widget.lines.join(" · ")}
              </div>
            ))}
          </div>
        )}

        {(queue.steering.length > 0 || queue.followUp.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-slate-200 bg-surface-subtle px-2.5 py-1.5 text-[11px]">
            {queue.steering.map((msg, idx) => (
              <Badge key={`steer-${idx}`} variant="warning">
                插话队列：{msg}
              </Badge>
            ))}
            {queue.followUp.map((msg, idx) => (
              <Badge key={`follow-${idx}`} variant="secondary">
                排队消息：{msg}
              </Badge>
            ))}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {attachments.map((assetId) => (
              <Badge key={assetId} variant="outline" className="gap-1 font-mono">
                @{assetId}
                {onRemoveAttachment && (
                  <button
                    type="button"
                    aria-label={`移除引用 ${assetId}`}
                    onClick={() => onRemoveAttachment(assetId)}
                    className="rounded-full p-0.5 hover:bg-muted cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </Badge>
            ))}
          </div>
        )}

        <Textarea
          value={text}
          onChange={(e) => setDraft({ text: e.target.value })}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          rows={3}
          placeholder={
            isRunning
              ? "运行中可输入插话（立即干预）或排队消息（Enter 默认排队，Shift+Enter 换行）..."
              : isDormant
                ? "当前会话已休眠，输入遥感分析指令发送后将自动恢复会话..."
                : "输入遥感分析指令，Enter 发送，Shift+Enter 换行..."
          }
          className="resize-none bg-surface-subtle"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={() => insertCommand("/plan")}
              className="font-mono text-muted-foreground"
            >
              /plan
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={() => insertCommand("/todos")}
              className="font-mono text-muted-foreground"
            >
              /todos
            </Button>
            {isDormant && (
              <span className="text-[11px] text-muted-foreground">
                发送消息将自动恢复会话
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {isRunning ? (
              <>
                <Button
                  variant="warning"
                  size="sm"
                  disabled={!canSubmit}
                  onClick={() => void submit("steer")}
                  title="在当前工具完成后立即插入引导指令"
                >
                  <Zap className="h-3.5 w-3.5" />
                  插话
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!canSubmit}
                  onClick={() => void submit("followUp")}
                  title="等待当前任务完成后顺序执行"
                >
                  <ListPlus className="h-3.5 w-3.5" />
                  排队
                </Button>
                <Button variant="destructive" size="sm" onClick={onAbort}>
                  <Square className="h-3 w-3 fill-current" />
                  中止
                </Button>
              </>
            ) : (
              <Button size="sm" disabled={!canSubmit} onClick={() => void submit()}>
                <Send className="h-3.5 w-3.5" />
                发送
                <CornerDownLeft className="h-3 w-3 opacity-70" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

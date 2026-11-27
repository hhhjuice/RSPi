import type { InteractiveUiRequest, RpcExtensionUIResponse } from "@rspi/protocol";
import {
  Check,
  ClipboardCheck,
  HelpCircle,
  Maximize2,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { usePlanStore } from "@/stores/plan-store";
import { isPlanConfirmation, useUiRequestStore } from "@/stores/ui-request-store";
import { PlanConfirmBody } from "./plan-confirm-card";

export interface UiRequestFormProps {
  request: InteractiveUiRequest;
  submitting: boolean;
  onRespond: (response: RpcExtensionUIResponse) => boolean;
}

export function UiRequestFormBody({ request, submitting, onRespond }: UiRequestFormProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const planMode = isPlanConfirmation(request, Object.keys(plansByTaskId));

  const [inputValue, setInputValue] = useState(
    request.method === "editor" ? (request.prefill ?? "") : "",
  );

  useEffect(() => {
    setInputValue(request.method === "editor" ? (request.prefill ?? "") : "");
  }, [request]);

  if (request.method === "confirm") {
    return (
      <div className="space-y-3">
        {request.message && (
          <pre className="max-h-52 overflow-auto rounded-xl border border-border bg-background/80 p-3 font-mono text-[12px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
            {request.message}
          </pre>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                confirmed: false,
              })
            }
          >
            <X className="h-3.5 w-3.5" />
            拒绝
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                confirmed: true,
              })
            }
          >
            <Check className="h-3.5 w-3.5" />
            {submitting ? "正在提交…" : "允许"}
          </Button>
        </div>
      </div>
    );
  }

  if (request.method === "select") {
    if (planMode) {
      return <PlanConfirmBody request={request} submitting={submitting} onRespond={onRespond} />;
    }
    return (
      <div className="space-y-2.5">
        <div className="flex flex-col gap-1.5">
          {request.options.map((option) => (
            <Button
              key={option}
              variant="outline"
              size="sm"
              disabled={submitting}
              onClick={() =>
                onRespond({
                  type: "extension_ui_response",
                  id: request.id,
                  value: option,
                })
              }
              className="justify-start text-left"
            >
              {option}
            </Button>
          ))}
        </div>
        <div className="flex justify-end">
          <Button
            variant="ghost"
            size="xs"
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                cancelled: true,
              })
            }
          >
            取消
          </Button>
        </div>
      </div>
    );
  }

  if (request.method === "input") {
    return (
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (submitting) return;
          onRespond({
            type: "extension_ui_response",
            id: request.id,
            value: inputValue,
          });
        }}
      >
        <Input
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          placeholder={request.placeholder ?? "请输入内容…"}
          disabled={submitting}
        />
        <div className="flex items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                cancelled: true,
              })
            }
          >
            取消
          </Button>
          <Button type="submit" size="sm" disabled={submitting}>
            {submitting ? "正在提交…" : "提交"}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (submitting) return;
        onRespond({
          type: "extension_ui_response",
          id: request.id,
          value: inputValue,
        });
      }}
    >
      <Textarea
        rows={6}
        value={inputValue}
        onChange={(e) => setInputValue(e.target.value)}
        disabled={submitting}
      />
      <div className="flex items-center justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={() =>
            onRespond({
              type: "extension_ui_response",
              id: request.id,
              cancelled: true,
            })
          }
        >
          取消
        </Button>
        <Button type="submit" size="sm" disabled={submitting}>
          {submitting ? "正在提交…" : "提交"}
        </Button>
      </div>
    </form>
  );
}

export function requestKindMeta(
  request: InteractiveUiRequest,
  knownTaskIds: Iterable<string>,
): { label: string; isPlan: boolean } {
  if (request.method === "confirm") return { label: "操作确认", isPlan: false };
  if (isPlanConfirmation(request, knownTaskIds)) return { label: "方案确认", isPlan: true };
  if (request.method === "select") return { label: "请选择", isPlan: false };
  return { label: "需要输入", isPlan: false };
}

export interface InlineUiRequestListProps {
  onRespond: (response: RpcExtensionUIResponse) => boolean;
}

export function InlineUiRequestList({ onRespond }: InlineUiRequestListProps) {
  const pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const submittingIds = useUiRequestStore((s) => s.submittingIds);
  const openModal = useUiRequestStore((s) => s.openModal);
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);

  if (pendingDialogs.length === 0) return null;
  const knownTaskIds = Object.keys(plansByTaskId);

  return (
    <div className="space-y-3 pt-1" data-testid="inline-ui-requests">
      {pendingDialogs.map((request) => {
        const meta = requestKindMeta(request, knownTaskIds);
        const submitting = Boolean(submittingIds[request.id]);
        return (
          <section
            key={request.id}
            className="animate-popover-in overflow-hidden rounded-2xl border border-amber-300/75 bg-surface shadow-float"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-amber-50/45 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                {request.method === "confirm" ? (
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
                ) : meta.isPlan ? (
                  <ClipboardCheck className="h-4 w-4 shrink-0 text-primary" />
                ) : (
                  <HelpCircle className="h-4 w-4 shrink-0 text-primary" />
                )}
                <Badge variant={request.method === "confirm" ? "warning" : "default"}>
                  {meta.label}
                </Badge>
                <span className="truncate text-[13px] font-semibold text-foreground">
                  {request.title}
                </span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-muted-foreground"
                aria-label="放大查看"
                title="弹窗放大查看"
                onClick={() => openModal(request.id)}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="p-4">
              <UiRequestFormBody
                request={request}
                submitting={submitting}
                onRespond={onRespond}
              />
            </div>
          </section>
        );
      })}
    </div>
  );
}

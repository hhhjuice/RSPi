import type { InteractiveUiRequest, RpcExtensionUIResponse } from "@rspi/protocol";
import { useEffect, useState } from "react";
import { ClipboardCheck, HelpCircle, Maximize2, ShieldAlert } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { usePlanStore } from "@/stores/plan-store";
import { isPlanConfirmation, useUiRequestStore } from "@/stores/ui-request-store";
import { PlanConfirmBody } from "./plan-confirm-card";

export interface UiRequestFormProps {
  request: InteractiveUiRequest;
  submitting: boolean;
  onRespond: (response: RpcExtensionUIResponse) => boolean;
  /** 位于 fill 色块内时，内部输入与预览改用白色表面以区分层次。 */
  onFill?: boolean;
}

export function UiRequestFormBody({ request, submitting, onRespond, onFill = false }: UiRequestFormProps) {
  const inner = onFill ? "bg-surface" : "bg-fill";
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const planMode = isPlanConfirmation(request, Object.keys(plansByTaskId));

  const [inputValue, setInputValue] = useState(
    request.method === "editor" ? (request.prefill ?? "") : "",
  );

  useEffect(() => {
    setInputValue(request.method === "editor" ? (request.prefill ?? "") : "");
  }, [request]);

  const cancel = () =>
    onRespond({
      type: "extension_ui_response",
      id: request.id,
      cancelled: true,
    });

  if (request.method === "confirm") {
    return (
      <div className="flex flex-col gap-6">
        {request.message && (
          <div
            className={cn(
              "max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-2xl p-4 font-mono text-sm leading-relaxed text-foreground",
              inner,
            )}
          >
            {request.message}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <Button
            variant="secondary"
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                confirmed: false,
              })
            }
          >
            拒绝
          </Button>
          <Button
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                confirmed: true,
              })
            }
          >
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
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-1">
          {request.options.map((option) => (
            <button
              key={option}
              type="button"
              disabled={submitting}
              onClick={() =>
                onRespond({
                  type: "extension_ui_response",
                  id: request.id,
                  value: option,
                })
              }
              className={cn(
                "flex h-10 items-center rounded-xl px-3 text-left text-sm text-foreground transition-colors disabled:pointer-events-none disabled:opacity-40 cursor-pointer",
                onFill ? "hover:bg-surface" : "hover:bg-fill",
              )}
            >
              {option}
            </button>
          ))}
        </div>
        <div className="flex justify-end">
          <Button variant="secondary" disabled={submitting} onClick={cancel}>
            取消
          </Button>
        </div>
      </div>
    );
  }

  if (request.method === "input") {
    return (
      <form
        className="flex flex-col gap-6"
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
          placeholder={request.placeholder}
          disabled={submitting}
          className={onFill ? "bg-surface" : undefined}
        />
        <div className="flex items-center justify-end gap-3">
          <Button variant="secondary" disabled={submitting} onClick={cancel}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            {submitting ? "正在提交…" : "提交"}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form
      className="flex flex-col gap-6"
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
        className={onFill ? "bg-surface" : undefined}
      />
      <div className="flex items-center justify-end gap-3">
        <Button variant="secondary" disabled={submitting} onClick={cancel}>
          取消
        </Button>
        <Button type="submit" disabled={submitting}>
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

/** 请求类型图标：审批、方案确认与一般询问。 */
export function RequestKindIcon({ request, isPlan }: { request: InteractiveUiRequest; isPlan: boolean }) {
  if (request.method === "confirm") return <ShieldAlert className="text-primary" />;
  if (isPlan) return <ClipboardCheck className="text-primary" />;
  return <HelpCircle className="text-primary" />;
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
    <div className="flex flex-col gap-4" data-testid="inline-ui-requests">
      {pendingDialogs.map((request) => {
        const meta = requestKindMeta(request, knownTaskIds);
        const submitting = Boolean(submittingIds[request.id]);
        return (
          <section
            key={request.id}
            aria-label={meta.label}
            className="group flex animate-popover-in flex-col gap-6 rounded-3xl bg-fill p-6"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <RequestKindIcon request={request} isPlan={meta.isPlan} />
                <h3 className="truncate text-lg font-semibold text-foreground">{request.title}</h3>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                className="reveal shrink-0"
                aria-label="放大查看"
                title="放大查看"
                onClick={() => openModal(request.id)}
              >
                <Maximize2 />
              </Button>
            </div>

            <UiRequestFormBody
              request={request}
              submitting={submitting}
              onRespond={onRespond}
              onFill
            />
          </section>
        );
      })}
    </div>
  );
}

import type { InteractiveUiRequest, RpcExtensionUIResponse } from "@rspi/protocol";
import { ClipboardCheck, HelpCircle, Maximize2, ShieldAlert } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { usePlanStore } from "@/stores/plan-store";
import { isPlanConfirmation, useUiRequestStore } from "@/stores/ui-request-store";
import { PlanConfirmBody } from "./plan-confirm-card";

export interface UiRequestFormProps { request: InteractiveUiRequest; submitting: boolean; onRespond: (response: RpcExtensionUIResponse) => boolean; onFill?: boolean }

export function UiRequestFormBody({ request, submitting, onRespond, onFill = false }: UiRequestFormProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const storedDraft = useUiRequestStore((s) => s.draftValues[request.id]);
  const setDraftValue = useUiRequestStore((s) => s.setDraftValue);
  const value = storedDraft ?? (request.method === "editor" ? (request.prefill ?? "") : "");
  const cancel = () => onRespond({ type: "extension_ui_response", id: request.id, cancelled: true });

  if (request.method === "confirm") {
    return (
      <div className="flex flex-col gap-6">
        {request.message && <div className={cn("max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-2xl p-4 font-mono text-sm leading-relaxed text-foreground", onFill ? "bg-surface" : "bg-fill")}>{request.message}</div>}
        <div className="flex flex-wrap items-center justify-end gap-3">
          <Button variant="secondary" disabled={submitting} onClick={() => onRespond({ type: "extension_ui_response", id: request.id, confirmed: false })}>拒绝</Button>
          <Button disabled={submitting} onClick={() => onRespond({ type: "extension_ui_response", id: request.id, confirmed: true })}>{submitting ? "正在提交…" : "允许"}</Button>
        </div>
      </div>
    );
  }
  if (request.method === "select") {
    if (isPlanConfirmation(request, Object.keys(plansByTaskId))) return <PlanConfirmBody request={request} submitting={submitting} onRespond={onRespond} />;
    return (
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-1">
          {request.options.map((opt) => (
            <button key={opt} type="button" disabled={submitting} onClick={() => onRespond({ type: "extension_ui_response", id: request.id, value: opt })} className={cn("flex h-10 items-center rounded-xl px-3 text-left text-sm text-foreground transition-colors disabled:pointer-events-none disabled:opacity-40 cursor-pointer", onFill ? "hover:bg-surface" : "hover:bg-fill")}>
              {opt}
            </button>
          ))}
        </div>
        <div className="flex justify-end"><Button variant="secondary" disabled={submitting} onClick={cancel}>取消</Button></div>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-6" onSubmit={(e) => { e.preventDefault(); if (!submitting) onRespond({ type: "extension_ui_response", id: request.id, value }); }}>
      {request.method === "editor" ? (
        <Textarea rows={6} value={value} onChange={(e) => setDraftValue(request.id, e.target.value)} disabled={submitting} className={onFill ? "bg-surface" : undefined} />
      ) : (
        <Input value={value} onChange={(e) => setDraftValue(request.id, e.target.value)} placeholder={request.placeholder} disabled={submitting} className={onFill ? "bg-surface" : undefined} />
      )}
      <div className="flex items-center justify-end gap-3">
        <Button variant="secondary" disabled={submitting} onClick={cancel}>取消</Button>
        <Button type="submit" disabled={submitting}>{submitting ? "正在提交…" : "提交"}</Button>
      </div>
    </form>
  );
}

export function requestKindMeta(request: InteractiveUiRequest, knownTaskIds: Iterable<string>) {
  if (request.method === "confirm") return { label: "操作确认", isPlan: false };
  if (isPlanConfirmation(request, knownTaskIds)) return { label: "方案确认", isPlan: true };
  return { label: request.method === "select" ? "请选择" : "需要输入", isPlan: false };
}

export const RequestKindIcon = ({ request, isPlan }: { request: InteractiveUiRequest; isPlan: boolean }) =>
  request.method === "confirm" ? <ShieldAlert className="text-primary" /> : isPlan ? <ClipboardCheck className="text-primary" /> : <HelpCircle className="text-primary" />;

export interface InlineUiRequestListProps { onRespond: (response: RpcExtensionUIResponse) => boolean }

export function InlineUiRequestList({ onRespond }: InlineUiRequestListProps) {
  const pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const submittingIds = useUiRequestStore((s) => s.submittingIds);
  const openModal = useUiRequestStore((s) => s.openModal);
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  if (!pendingDialogs.length) return null;
  const known = Object.keys(plansByTaskId);
  return (
    <div className="flex flex-col gap-4" data-testid="inline-ui-requests">
      {pendingDialogs.map((req) => {
        const meta = requestKindMeta(req, known);
        return (
          <section key={req.id} aria-label={meta.label} className="group flex animate-popover-in flex-col gap-6 rounded-3xl bg-fill p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3"><RequestKindIcon request={req} isPlan={meta.isPlan} /><h3 className="truncate text-lg font-semibold text-foreground">{req.title}</h3></div>
              <Button variant="ghost" size="icon-sm" className="reveal shrink-0" aria-label="放大查看" title="放大查看" onClick={() => openModal(req.id)}><Maximize2 /></Button>
            </div>
            <UiRequestFormBody request={req} submitting={Boolean(submittingIds[req.id])} onRespond={onRespond} onFill />
          </section>
        );
      })}
    </div>
  );
}

import type { RpcExtensionUIResponse } from "@rspi/protocol";
import { ChevronRight } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { RequestKindIcon, requestKindMeta, UiRequestFormBody } from "./inline-ui-request";

export interface UiRequestModalProps { onRespond: (response: RpcExtensionUIResponse) => boolean }

export function UiRequestModal({ onRespond }: UiRequestModalProps) {
  const { pendingDialogs, activeModalId, submittingIds, dismissModal, openModal } = useUiRequestStore();
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const idx = pendingDialogs.findIndex((item) => item.id === activeModalId);
  const active = idx >= 0 ? pendingDialogs[idx] : null;
  if (!active) return null;

  const meta = requestKindMeta(active, Object.keys(plansByTaskId));
  const step = (d: number) => openModal(pendingDialogs[(idx + d + pendingDialogs.length) % pendingDialogs.length].id);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) dismissModal(); }}>
      <DialogContent className={meta.isPlan ? "max-w-xl" : "max-w-lg"}>
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-3 pr-12"><RequestKindIcon request={active} isPlan={meta.isPlan} /><DialogTitle className="text-lg font-semibold">{active.title}</DialogTitle></div>
          <DialogDescription>{meta.label}</DialogDescription>
        </DialogHeader>
        {pendingDialogs.length > 1 && (
          <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
            <span className="tabular-nums">{idx + 1} / {pendingDialogs.length}</span>
            <div className="flex items-center gap-1">
              <Button size="icon-sm" variant="ghost" aria-label="上一项" onClick={() => step(-1)}><ChevronRight className="rotate-180" /></Button>
              <Button size="icon-sm" variant="ghost" aria-label="下一项" onClick={() => step(1)}><ChevronRight /></Button>
            </div>
          </div>
        )}
        <UiRequestFormBody key={active.id} request={active} submitting={Boolean(submittingIds[active.id])} onRespond={onRespond} />
      </DialogContent>
    </Dialog>
  );
}

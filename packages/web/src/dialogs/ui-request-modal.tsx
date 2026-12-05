import type { RpcExtensionUIResponse } from "@rspi/protocol";
import { ChevronRight } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { RequestKindIcon, requestKindMeta, UiRequestFormBody } from "./inline-ui-request";

export interface UiRequestModalProps {
  onRespond: (response: RpcExtensionUIResponse) => boolean;
}

export function UiRequestModal({ onRespond }: UiRequestModalProps) {
  const pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const activeModalId = useUiRequestStore((s) => s.activeModalId);
  const submittingIds = useUiRequestStore((s) => s.submittingIds);
  const dismissModal = useUiRequestStore((s) => s.dismissModal);
  const openModal = useUiRequestStore((s) => s.openModal);
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);

  const activeIndex = pendingDialogs.findIndex((item) => item.id === activeModalId);
  const active = activeIndex >= 0 ? pendingDialogs[activeIndex] : null;
  if (!active) return null;

  const meta = requestKindMeta(active, Object.keys(plansByTaskId));
  const submitting = Boolean(submittingIds[active.id]);

  return (
    <Dialog
      open={true}
      onOpenChange={(open) => {
        if (!open) dismissModal();
      }}
    >
      <DialogContent className={meta.isPlan ? "max-w-xl" : "max-w-lg"}>
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-3 pr-12">
            <RequestKindIcon request={active} isPlan={meta.isPlan} />
            <DialogTitle className="text-lg font-semibold">{active.title}</DialogTitle>
          </div>
          <DialogDescription>{meta.label}</DialogDescription>
        </DialogHeader>

        {pendingDialogs.length > 1 && (
          <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
            <span className="tabular-nums">
              {activeIndex + 1} / {pendingDialogs.length}
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="上一项"
                onClick={() =>
                  openModal(
                    pendingDialogs[(activeIndex - 1 + pendingDialogs.length) % pendingDialogs.length].id,
                  )
                }
              >
                <ChevronRight className="rotate-180" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="下一项"
                onClick={() =>
                  openModal(pendingDialogs[(activeIndex + 1) % pendingDialogs.length].id)
                }
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
        )}

        <UiRequestFormBody
          key={active.id}
          request={active}
          submitting={submitting}
          onRespond={onRespond}
        />
      </DialogContent>
    </Dialog>
  );
}

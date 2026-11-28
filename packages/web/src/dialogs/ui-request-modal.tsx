import type { RpcExtensionUIResponse } from "@rspi/protocol";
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
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);

  const active = pendingDialogs.find((item) => item.id === activeModalId) ?? null;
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

        <UiRequestFormBody
          request={active}
          submitting={submitting}
          onRespond={onRespond}
        />
      </DialogContent>
    </Dialog>
  );
}

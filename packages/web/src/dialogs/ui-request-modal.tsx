import type { RpcExtensionUIResponse } from "@rspi/protocol";
import { ClipboardCheck, HelpCircle, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { requestKindMeta, UiRequestFormBody } from "./inline-ui-request";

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
          <div className="mb-1 flex items-center gap-2">
            {active.method === "confirm" ? (
              <ShieldAlert className="h-4 w-4 text-amber-600" />
            ) : meta.isPlan ? (
              <ClipboardCheck className="h-4 w-4 text-primary" />
            ) : (
              <HelpCircle className="h-4 w-4 text-primary" />
            )}
            <Badge variant={active.method === "confirm" ? "warning" : "default"}>
              {meta.label}
            </Badge>
          </div>
          <DialogTitle>{active.title}</DialogTitle>
          <DialogDescription className="sr-only">请确认以下操作以继续</DialogDescription>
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

import type { RpcExtensionUIResponse } from "@rspi/protocol";
import { ClipboardCheck, HelpCircle, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
            {pendingDialogs.length > 1 && (
              <span className="text-[11px] text-muted-foreground">
                还有 {pendingDialogs.length - 1} 项待处理
              </span>
            )}
          </div>
          <DialogTitle>{active.title}</DialogTitle>
          <DialogDescription>
            该请求在答复前将持续挂起；刷新页面或断线重连后会自动恢复。
          </DialogDescription>
        </DialogHeader>

        <UiRequestFormBody
          request={active}
          submitting={submitting}
          onRespond={onRespond}
        />

        <div className="flex items-center justify-between border-t border-border pt-2">
          <span className="text-[11px] text-muted-foreground">
            暂退弹窗不会取消审批，可在对话区随时继续操作。
          </span>
          <Button variant="ghost" size="xs" onClick={dismissModal}>
            查看对话
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

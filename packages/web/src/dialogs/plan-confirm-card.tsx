import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
import { ClipboardList, GitBranch, Layers } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { usePlanStore } from "@/stores/plan-store";

type SelectUiRequest = Extract<InteractiveUiRequest, { method: "select" }>;

export interface PlanConfirmBodyProps {
  request: SelectUiRequest;
  submitting: boolean;
  onRespond: (response: RpcExtensionUIResponse) => boolean;
}

export function resolvePlanForRequest(
  title: string,
  plansByTaskId: Record<string, Plan>,
  activeTaskId: string | null,
): Plan | null {
  for (const [taskId, plan] of Object.entries(plansByTaskId)) {
    if (taskId && title.includes(taskId)) return plan;
  }
  if (activeTaskId && plansByTaskId[activeTaskId]) {
    return plansByTaskId[activeTaskId];
  }
  const all = Object.values(plansByTaskId);
  return all.find((plan) => plan.status === "draft") ?? all.at(-1) ?? null;
}

function optionVariant(option: string): "default" | "outline" | "destructive" {
  const trimmed = option.trim();
  if (/^(?:执行|approve|execute|proceed|run|confirm)/i.test(trimmed)) return "default";
  if (/^(?:取消|拒绝|cancel|reject|abort)/i.test(trimmed)) return "destructive";
  return "outline";
}

export function PlanConfirmBody({ request, submitting, onRespond }: PlanConfirmBodyProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const activeTaskId = usePlanStore((s) => s.activeTaskId);
  const plan = resolvePlanForRequest(request.title, plansByTaskId, activeTaskId);

  return (
    <div className="space-y-3">
      {plan ? (
        <div className="space-y-2.5 rounded-md border border-border bg-surface-subtle p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <ClipboardList className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <div>
                <div className="text-xs font-semibold text-foreground">{plan.goal}</div>
                <div className="font-mono text-[11px] text-muted-foreground">
                  任务 ID：{plan.taskId}
                </div>
              </div>
            </div>
            <Badge variant="outline">{plan.steps.length} 个步骤</Badge>
          </div>

          {plan.inputs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <Layers className="h-3 w-3 shrink-0" />
              <span>输入资产：</span>
              {plan.inputs.map((assetId) => (
                <Badge key={assetId} variant="secondary" className="font-mono text-[10px]">
                  {assetId}
                </Badge>
              ))}
            </div>
          )}

          <ol className="space-y-1.5">
            {plan.steps.map((step, index) => (
              <li
                key={step.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-surface px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[10px] font-semibold text-muted-foreground">
                    {index + 1}
                  </span>
                  <span className="truncate font-medium text-foreground">{step.title}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {step.executor}
                  </Badge>
                  {step.dependsOn.length > 0 && (
                    <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-muted-foreground">
                      <GitBranch className="h-2.5 w-2.5" />
                      {step.dependsOn.join(",")}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          请确认当前分析计划的处理方式（执行、修改或取消）。
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {request.options.map((option) => (
          <Button
            key={option}
            size="sm"
            variant={optionVariant(option)}
            disabled={submitting}
            onClick={() =>
              onRespond({
                type: "extension_ui_response",
                id: request.id,
                value: option,
              })
            }
          >
            {option}
          </Button>
        ))}
      </div>
    </div>
  );
}

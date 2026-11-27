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

const EXECUTOR_LABELS: Record<string, string> = {
  main: "主助手",
  "data-inspector": "数据勘查",
  "rs-analyst": "遥感分析",
  reporter: "报告撰写",
};

export function resolvePlanForRequest(
  title: string,
  plansByTaskId: Record<string, Plan>,
  knownTaskIds: Iterable<string>,
): Plan | null {
  const matches = [...new Set([...Object.keys(plansByTaskId), ...knownTaskIds])].filter((taskId) => {
    if (!taskId) return false;
    const escaped = taskId.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    return new RegExp("(?<![\\p{L}\\p{N}_.-])" + escaped + "(?![\\p{L}\\p{N}_.-])", "u").test(title);
  });
  const [taskId] = matches;
  return matches.length === 1 && Object.hasOwn(plansByTaskId, taskId) ? plansByTaskId[taskId] : null;
}

function optionVariant(option: string): "default" | "outline" | "destructive" {
  const trimmed = option.trim();
  if (/^(?:执行|approve|execute|proceed|run|confirm)/i.test(trimmed)) return "default";
  if (/^(?:取消|拒绝|cancel|reject|abort)/i.test(trimmed)) return "destructive";
  return "outline";
}

export function PlanConfirmBody({ request, submitting, onRespond }: PlanConfirmBodyProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const tasks = usePlanStore((s) => s.tasks);
  const plan = resolvePlanForRequest(request.title, plansByTaskId, tasks.map((task) => task.taskId));

  return (
    <div className="space-y-3.5">
      {plan ? (
        <div className="space-y-3 rounded-xl border border-border bg-background/70 p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <ClipboardList className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <div className="text-[13px] font-semibold text-foreground">{plan.goal}</div>
            </div>
            <Badge variant="outline">{plan.steps.length} 个步骤</Badge>
          </div>

          {plan.inputs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <Layers className="h-3 w-3 shrink-0" />
              <span>使用数据：</span>
              {plan.inputs.map((assetId) => (
                <Badge key={assetId} variant="secondary" className="font-mono text-[10.5px]">
                  {assetId}
                </Badge>
              ))}
            </div>
          )}

          <ol className="space-y-1.5">
            {plan.steps.map((step, index) => (
              <li
                key={step.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs shadow-2xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent font-mono text-[10.5px] font-semibold text-primary">
                    {index + 1}
                  </span>
                  <span className="truncate font-medium text-foreground">{step.title}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge variant="secondary" className="text-[10.5px]">
                    {EXECUTOR_LABELS[step.executor] ?? step.executor}
                  </Badge>
                  {step.dependsOn.length > 0 && (
                    <span className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-subtle-foreground">
                      <GitBranch className="h-2.5 w-2.5" />
                      {step.dependsOn.join(", ")}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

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

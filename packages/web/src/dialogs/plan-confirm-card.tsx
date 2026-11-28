import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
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

function optionVariant(option: string): "default" | "secondary" {
  return /^(?:执行|approve|execute|proceed|run|confirm)/i.test(option.trim()) ? "default" : "secondary";
}

export function PlanConfirmBody({ request, submitting, onRespond }: PlanConfirmBodyProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const tasks = usePlanStore((s) => s.tasks);
  const plan = resolvePlanForRequest(request.title, plansByTaskId, tasks.map((task) => task.taskId));

  return (
    <div className="flex flex-col gap-6">
      {plan ? (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-1">
            <div className="text-lg font-semibold text-foreground">{plan.goal}</div>
            {plan.inputs.length > 0 && (
              <div className="break-words font-mono text-sm text-muted-foreground">
                {plan.inputs.join(" · ")}
              </div>
            )}
          </div>

          <ol className="flex flex-col gap-4">
            {plan.steps.map((step, index) => {
              const detail = [
                EXECUTOR_LABELS[step.executor] ?? step.executor,
                step.dependsOn.length > 0 ? `依赖 ${step.dependsOn.join(", ")}` : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={step.id} className="flex gap-4">
                  <span className="w-6 shrink-0 text-right text-base font-semibold tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-base font-medium text-foreground">{step.title}</span>
                    <span className="text-sm text-muted-foreground">{detail}</span>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-3">
        {request.options.map((option) => (
          <Button
            key={option}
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

import type { InteractiveUiRequest, Plan, RpcExtensionUIResponse } from "@rspi/protocol";
import { Button } from "@/components/ui/button";
import { usePlanStore } from "@/stores/plan-store";

type SelectUiRequest = Extract<InteractiveUiRequest, { method: "select" }>;
export interface PlanConfirmBodyProps { request: SelectUiRequest; submitting: boolean; onRespond: (response: RpcExtensionUIResponse) => boolean }
export const EXECUTOR_LABELS: Record<string, string> = { main: "主助手", "data-inspector": "数据勘查", "rs-analyst": "遥感分析", reporter: "报告撰写" };

export function resolvePlanForRequest(title: string, plansByTaskId: Record<string, Plan>, knownTaskIds: Iterable<string>): Plan | null {
  const matches = [...new Set([...Object.keys(plansByTaskId), ...knownTaskIds])].filter((id) =>
    Boolean(id) && new RegExp(`(?<![\\p{L}\\p{N}_.-])${id.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\p{L}\\p{N}_.-])`, "u").test(title),
  );
  return matches.length === 1 && Object.hasOwn(plansByTaskId, matches[0]) ? plansByTaskId[matches[0]] : null;
}

export function PlanConfirmBody({ request, submitting, onRespond }: PlanConfirmBodyProps) {
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const tasks = usePlanStore((s) => s.tasks);
  const plan = resolvePlanForRequest(request.title, plansByTaskId, tasks.map((t) => t.taskId));
  return (
    <div className="flex flex-col gap-6">
      {plan && (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-1">
            <div className="text-lg font-semibold text-foreground">{plan.goal}</div>
            {plan.inputs.length > 0 && <div className="break-words font-mono text-sm text-muted-foreground">{plan.inputs.join(" · ")}</div>}
          </div>
          <ol className="flex flex-col gap-4">
            {plan.steps.map((s, i) => (
              <li key={s.id} className="flex gap-4">
                <span className="w-6 shrink-0 text-right text-base font-semibold tabular-nums text-muted-foreground">{i + 1}</span>
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-base font-medium text-foreground">{s.title}</span>
                  <span className="text-sm text-muted-foreground">{[EXECUTOR_LABELS[s.executor] ?? s.executor, s.dependsOn.length ? `依赖 ${s.dependsOn.join(", ")}` : null].filter(Boolean).join(" · ")}</span>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {request.options.map((opt) => (
          <Button key={opt} variant={/^(?:执行|approve|execute|proceed|run|confirm)/i.test(opt.trim()) ? "default" : "secondary"} disabled={submitting} onClick={() => onRespond({ type: "extension_ui_response", id: request.id, value: opt })}>{opt}</Button>
        ))}
      </div>
    </div>
  );
}

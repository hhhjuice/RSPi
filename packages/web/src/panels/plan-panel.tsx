import type { PlanStep } from "@rspi/protocol";
import { useId } from "react";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { dispatchRows } from "@/chat/tool-data";
import { TaskSelector } from "./task-selector";

export const statusLabels: Record<string, string> = {
  draft: "草案",
  approved: "已批准",
  pending: "待执行",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

function DependencyGraph({ steps }: { steps: PlanStep[] }) {
  const marker = useId();
  const levels = new Map<string, number>();
  // Lay out independent steps in the same column. Old incomplete plans may contain dangling edges.
  let remaining = [...steps];
  while (remaining.length) {
    const ready = remaining.filter((step) =>
      (step.dependsOn ?? []).every((id) => levels.has(id) || !steps.some((s) => s.id === id)),
    );
    if (!ready.length) {
      for (const step of remaining) levels.set(step.id, 0);
      break;
    }
    for (const step of ready)
      levels.set(step.id, Math.max(-1, ...(step.dependsOn ?? []).map((id) => levels.get(id) ?? -1)) + 1);
    remaining = remaining.filter((step) => !levels.has(step.id));
  }
  const counts = new Map<number, number>();
  const nodes = new Map(
    steps.map((step) => {
      const level = levels.get(step.id) ?? 0;
      const row = counts.get(level) ?? 0;
      counts.set(level, row + 1);
      return [step.id, { x: level * 106 + 8, y: row * 42 + 8 }];
    }),
  );
  return (
    <div className="overflow-x-auto rounded border bg-surface-subtle p-1">
      <svg
        role="img"
        aria-label="步骤依赖关系图"
        width={Math.max(0, ...levels.values()) * 106 + 96}
        height={Math.max(1, ...counts.values()) * 42 + 20}
      >
        <defs>
          <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="#789099" />
          </marker>
        </defs>
        {steps.flatMap((step) =>
          (step.dependsOn ?? []).map((id) => {
            const from = nodes.get(id),
              to = nodes.get(step.id);
            if (!from || !to) return null;
            const x = from.x + 72,
              y = from.y + 12;
            // A shortcut edge such as s1 → s3 curves below the intermediate node.
            const path =
              from.y === to.y && to.x - from.x > 106
                ? `M${from.x + 36},${from.y + 25} C${x},${y + 42} ${to.x},${y + 42} ${to.x + 36},${to.y + 27}`
                : `M${x},${y} C${x + 20},${y} ${to.x - 20},${to.y + 12} ${to.x - 3},${to.y + 12}`;
            return (
              <path
                key={id + "/" + step.id}
                d={path}
                fill="none"
                stroke="#789099"
                markerEnd={`url(#${marker})`}
              />
            );
          }),
        )}
        {steps.map((step) => {
          const { x, y } = nodes.get(step.id)!;
          return (
            <g key={step.id}>
              <title>
                {step.id} · {step.title}
              </title>
              <rect
                x={x}
                y={y}
                width="72"
                height="24"
                rx="5"
                fill={step.status === "running" ? "#e0f2fe" : "#fff"}
                stroke="#91a7ae"
              />
              <text x={x + 36} y={y + 16} textAnchor="middle" fontSize="11">
                {step.id.length > 10 ? step.id.slice(0, 9) + "…" : step.id}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function PlanPanel({ projectId }: { projectId: string }) {
  const id = usePlanStore((s) => s.activeTaskId);
  const plan = usePlanStore((s) => (id ? s.plansByTaskId[id] : undefined));
  const status = usePlanStore((s) => s.tasks.find((task) => task.taskId === id)?.status);
  const calls = useChatStore((s) => s.toolCalls);
  const live = Object.values(calls)
    .filter((c) => c.name === "dispatch" && c.status === "running")
    .flatMap((c) => dispatchRows(c, id ?? undefined));
  return (
    <div className="panel-body">
      <TaskSelector projectId={projectId} />
      {plan ? (
        <>
          <div className="panel-heading">
            <h2>{plan.goal}</h2>
            <span className="status-chip">{statusLabels[status ?? plan.status] ?? status}</span>
          </div>
          {plan.steps.length > 0 && <DependencyGraph steps={plan.steps} />}
          <ol className="space-y-2">
            {plan.steps.map((step) => {
              const start = Date.parse(step.metrics?.startedAt ?? "");
              const stop = Date.parse(step.metrics?.endedAt ?? "");
              const progress = live.find((row) => row.stepId === step.id);
              return (
                <li key={step.id} className="panel-section">
                  <div className="panel-heading">
                    <h3>
                      <code>{step.id}</code> {step.title}
                    </h3>
                    <span className="status-chip">
                      {statusLabels[progress?.status ?? step.status] ?? step.status}
                    </span>
                  </div>
                  <div className="panel-hint">
                    {step.executor}
                    {Number.isFinite(start) &&
                      Number.isFinite(stop) &&
                      ` · ${Math.max(0, (stop - start) / 1000).toLocaleString()} 秒`}
                    {step.metrics?.tokens != null && ` · ${step.metrics.tokens.toLocaleString()} token`}
                  </div>
                  {step.dependsOn?.length > 0 && (
                    <div className="panel-hint">依赖 {step.dependsOn.join("、")}</div>
                  )}
                  {(progress?.summary || step.result?.summary) && (
                    <p>{progress?.summary || step.result?.summary}</p>
                  )}
                </li>
              );
            })}
          </ol>
          {!!plan.revisions?.length && (
            <details className="panel-section">
              <summary>修订记录（{plan.revisions.length}）</summary>
              {plan.revisions.map((r, i) => (
                <div key={i} className="mt-2">
                  <strong>{r.reason}</strong>
                  <div className="panel-hint">{r.at}</div>
                  <p>{r.diff}</p>
                </div>
              ))}
            </details>
          )}
        </>
      ) : (
        <p className="panel-hint">{id ? "此任务尚无计划" : "暂无任务计划"}</p>
      )}
    </div>
  );
}

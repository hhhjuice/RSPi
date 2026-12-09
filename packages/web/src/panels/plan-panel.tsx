import type { PlanStep } from "@rspi/protocol";
import { useId } from "react";
import { dispatchRows } from "@/chat/tool-data";
import { AlertCircle, Check, ChevronRight } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { TaskSelector } from "./task-selector";

export const statusLabels: Record<string, string> = {
  draft: "草案",
  approved: "已批准",
  pending: "待执行",
  running: "进行中",
  done: "已完成",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

const EXECUTOR_LABELS: Record<string, string> = {
  main: "主助手",
  "data-inspector": "数据勘查",
  "rs-analyst": "遥感分析",
  reporter: "报告撰写",
};

function nodeColors(status: string): { fill: string; stroke: string; text: string } {
  switch (status) {
    case "running":
      return { fill: "var(--surface)", stroke: "var(--primary)", text: "var(--primary)" };
    case "done":
      return { fill: "var(--surface)", stroke: "var(--success)", text: "var(--success)" };
    case "failed":
      return { fill: "var(--surface)", stroke: "var(--destructive)", text: "var(--destructive)" };
    default:
      return { fill: "var(--surface)", stroke: "var(--border-strong)", text: "var(--foreground)" };
  }
}

function StepStatus({ status }: { status: string }) {
  if (status === "running") {
    return (
      <span
        role="img"
        aria-label={statusLabels.running}
        title={statusLabels.running}
        className="inline-flex size-6 shrink-0 items-center justify-center"
      >
        <span className="size-2 rounded-full bg-primary" />
      </span>
    );
  }
  if (status === "done") {
    return (
      <Check
        aria-label={statusLabels.done}
        title={statusLabels.done}
        className="text-success"
      />
    );
  }
  if (status === "failed") {
    return (
      <AlertCircle
        aria-label={statusLabels.failed}
        title={statusLabels.failed}
        className="text-destructive"
      />
    );
  }
  if (status === "skipped" || status === "cancelled") {
    return <span className="shrink-0 text-sm text-muted-foreground">{statusLabels[status]}</span>;
  }
  return null;
}

const NODE_W = 96;
const NODE_H = 36;
const COL_STEP = 136;
const ROW_STEP = 48;
const GRAPH_PAD = 4;

function DependencyGraph({ steps }: { steps: PlanStep[] }) {
  const marker = useId();
  const levels = new Map<string, number>();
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
      return [step.id, { x: level * COL_STEP + GRAPH_PAD, y: row * ROW_STEP + GRAPH_PAD }];
    }),
  );
  const width = Math.max(0, ...levels.values()) * COL_STEP + NODE_W + GRAPH_PAD * 2;
  const height = Math.max(1, ...counts.values()) * ROW_STEP + 16;

  return (
    <div className="overflow-x-auto">
      <svg role="img" aria-label="步骤依赖关系图" width={width} height={height}>
        <defs>
          <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="var(--muted-foreground)" />
          </marker>
        </defs>
        {steps.flatMap((step) =>
          (step.dependsOn ?? []).map((id) => {
            const from = nodes.get(id);
            const to = nodes.get(step.id);
            if (!from || !to) return null;
            const x = from.x + NODE_W;
            const y = from.y + NODE_H / 2;
            const path =
              from.y === to.y && to.x - from.x > COL_STEP
                ? `M${from.x + NODE_W / 2},${from.y + NODE_H + 1} C${x},${y + 36} ${to.x},${y + 36} ${to.x + NODE_W / 2},${to.y + NODE_H + 3}`
                : `M${x},${y} C${x + 20},${y} ${to.x - 20},${to.y + NODE_H / 2} ${to.x - 4},${to.y + NODE_H / 2}`;
            return (
              <path
                key={id + "/" + step.id}
                d={path}
                fill="none"
                stroke="var(--muted-foreground)"
                strokeWidth="1.25"
                markerEnd={`url(#${marker})`}
              />
            );
          }),
        )}
        {steps.map((step) => {
          const { x, y } = nodes.get(step.id)!;
          const colors = nodeColors(step.status);
          return (
            <g key={step.id}>
              <title>
                {step.id} · {step.title}
              </title>
              <rect
                x={x}
                y={y}
                width={NODE_W}
                height={NODE_H}
                rx="12"
                fill={colors.fill}
                stroke={colors.stroke}
                strokeWidth="1.25"
              />
              <text
                x={x + NODE_W / 2}
                y={y + NODE_H / 2}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize="14"
                fontWeight="500"
                fill={colors.text}
              >
                {step.id.length > 9 ? step.id.slice(0, 8) + "…" : step.id}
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

  const effectivePlanStatus = status ?? plan?.status;
  const planStatusTrailing =
    plan && effectivePlanStatus ? (
      effectivePlanStatus === "failed" ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
          <AlertCircle className="text-destructive" />
          {statusLabels.failed}
        </span>
      ) : (
        <Badge
          variant={
            effectivePlanStatus === "running"
              ? "default"
              : effectivePlanStatus === "done"
                ? "success"
                : "secondary"
          }
        >
          {statusLabels[effectivePlanStatus] ?? effectivePlanStatus}
        </Badge>
      )
    ) : undefined;

  return (
    <div className="panel-body">
      <TaskSelector projectId={projectId} trailing={planStatusTrailing} />
      {plan ? (
        <>
          {plan.steps.length > 0 && <DependencyGraph steps={plan.steps} />}

          <ol className="flex flex-col gap-6">
            {plan.steps.map((step, index) => {
              const start = Date.parse(step.metrics?.startedAt ?? "");
              const stop = Date.parse(step.metrics?.endedAt ?? "");
              const progress = live.find((row) => row.stepId === step.id);
              const effectiveStatus = progress?.status ?? step.status;
              const summary = progress?.summary || step.result?.summary;
              const meta = [
                EXECUTOR_LABELS[step.executor] ?? step.executor,
                Number.isFinite(start) && Number.isFinite(stop)
                  ? `${Math.max(0, (stop - start) / 1000).toLocaleString()} 秒`
                  : undefined,
                step.metrics?.tokens != null
                  ? `${step.metrics.tokens.toLocaleString()} token`
                  : undefined,
                step.dependsOn?.length ? `前置 ${step.dependsOn.join("、")}` : undefined,
              ].filter(Boolean);

              return (
                <li key={step.id} className="flex items-start gap-3">
                  <span className="w-8 shrink-0 text-lg font-semibold leading-6 text-muted-foreground tabular-nums">
                    {index + 1}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="min-w-0 truncate text-base font-medium leading-6 text-foreground">
                        {step.title}
                      </h3>
                      <StepStatus status={effectiveStatus} />
                    </div>

                    {meta.length > 0 && (
                      <div className="text-sm text-muted-foreground tabular-nums">
                        {meta.join(" · ")}
                      </div>
                    )}

                    {summary && (
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {summary}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {!!plan.revisions?.length && (
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight className="text-muted-foreground transition-transform group-open:rotate-90" />
                <span>方案调整记录（{plan.revisions.length}）</span>
              </summary>
              <ul className="mt-3 flex flex-col gap-3 pl-8">
                {plan.revisions.map((r, i) => (
                  <li key={i} className="text-sm text-muted-foreground">
                    <div>{r.reason}</div>
                    <div className="tabular-nums">{r.at}</div>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {id ? "当前任务尚未生成执行计划" : "暂无分析计划"}
        </p>
      )}
    </div>
  );
}

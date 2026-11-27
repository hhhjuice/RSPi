import type { PlanStep } from "@rspi/protocol";
import { ClipboardList, GitBranch } from "lucide-react";
import { useId } from "react";
import { Badge } from "@/components/ui/badge";
import { dispatchRows } from "@/chat/tool-data";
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

function statusBadgeVariant(status?: string): "default" | "secondary" | "success" | "warning" | "destructive" {
  if (status === "done") return "success";
  if (status === "running") return "default";
  if (status === "failed") return "destructive";
  if (status === "approved") return "warning";
  return "secondary";
}

function nodeColors(status: string): { fill: string; stroke: string; text: string } {
  switch (status) {
    case "running":
      return { fill: "#e8f4f7", stroke: "#0b5d73", text: "#0b5d73" };
    case "done":
      return { fill: "#ecfdf5", stroke: "#15803d", text: "#15803d" };
    case "failed":
      return { fill: "#fef2f2", stroke: "#dc2626", text: "#b91c1c" };
    default:
      return { fill: "#ffffff", stroke: "#cbd5e1", text: "#1d1d1f" };
  }
}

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
      return [step.id, { x: level * 114 + 10, y: row * 44 + 10 }];
    }),
  );
  return (
    <div className="overflow-x-auto rounded-2xl border border-border bg-surface p-2 shadow-card">
      <svg
        role="img"
        aria-label="步骤依赖关系图"
        width={Math.max(0, ...levels.values()) * 114 + 104}
        height={Math.max(1, ...counts.values()) * 44 + 20}
      >
        <defs>
          <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill="#94a3b8" />
          </marker>
        </defs>
        {steps.flatMap((step) =>
          (step.dependsOn ?? []).map((id) => {
            const from = nodes.get(id),
              to = nodes.get(step.id);
            if (!from || !to) return null;
            const x = from.x + 80,
              y = from.y + 13;
            const path =
              from.y === to.y && to.x - from.x > 114
                ? `M${from.x + 40},${from.y + 27} C${x},${y + 42} ${to.x},${y + 42} ${to.x + 40},${to.y + 29}`
                : `M${x},${y} C${x + 20},${y} ${to.x - 20},${to.y + 13} ${to.x - 3},${to.y + 13}`;
            return (
              <path
                key={id + "/" + step.id}
                d={path}
                fill="none"
                stroke="#94a3b8"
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
                width="80"
                height="26"
                rx="8"
                fill={colors.fill}
                stroke={colors.stroke}
                strokeWidth="1.25"
              />
              <text
                x={x + 40}
                y={y + 16.5}
                textAnchor="middle"
                fontSize="11"
                fontWeight="500"
                fill={colors.text}
              >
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
            <h2 className="text-[14px] font-semibold tracking-tight text-foreground">{plan.goal}</h2>
            <Badge variant={statusBadgeVariant(status ?? plan.status)}>
              {statusLabels[status ?? plan.status] ?? status}
            </Badge>
          </div>

          {plan.steps.length > 0 && <DependencyGraph steps={plan.steps} />}

          <ol className="space-y-2.5">
            {plan.steps.map((step, index) => {
              const start = Date.parse(step.metrics?.startedAt ?? "");
              const stop = Date.parse(step.metrics?.endedAt ?? "");
              const progress = live.find((row) => row.stepId === step.id);
              const effectiveStatus = progress?.status ?? step.status;
              return (
                <li key={step.id} className="panel-section">
                  <div className="panel-heading">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-primary">
                        {index + 1}
                      </span>
                      <h3 className="truncate text-[13px] font-semibold text-foreground">
                        {step.title}
                      </h3>
                    </div>
                    <Badge variant={statusBadgeVariant(effectiveStatus)}>
                      {statusLabels[effectiveStatus] ?? effectiveStatus}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pl-7 text-[11.5px] text-muted-foreground">
                    <span>{EXECUTOR_LABELS[step.executor] ?? step.executor}</span>
                    {Number.isFinite(start) && Number.isFinite(stop) && (
                      <span className="tabular-nums">
                        · {Math.max(0, (stop - start) / 1000).toLocaleString()} 秒
                      </span>
                    )}
                    {step.metrics?.tokens != null && (
                      <span className="tabular-nums">
                        · {step.metrics.tokens.toLocaleString()} token
                      </span>
                    )}
                    {step.dependsOn?.length > 0 && (
                      <span className="inline-flex items-center gap-1 text-subtle-foreground">
                        <GitBranch className="h-3 w-3" />
                        前置 {step.dependsOn.join("、")}
                      </span>
                    )}
                  </div>

                  {(progress?.summary || step.result?.summary) && (
                    <p className="pl-7 text-[12.5px] leading-relaxed text-foreground/90">
                      {progress?.summary || step.result?.summary}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>

          {!!plan.revisions?.length && (
            <details className="panel-section">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                方案调整记录（{plan.revisions.length}）
              </summary>
              <div className="mt-2 space-y-2">
                {plan.revisions.map((r, i) => (
                  <div key={i} className="rounded-xl bg-background/70 px-3 py-2 text-xs">
                    <div className="font-medium text-foreground">{r.reason}</div>
                    <div className="mt-0.5 text-[11px] text-subtle-foreground">{r.at}</div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border-strong bg-surface/60 px-4 py-10 text-center">
          <ClipboardList className="h-6 w-6 text-subtle-foreground/70" />
          <p className="text-xs text-muted-foreground">
            {id ? "当前任务尚未生成执行计划" : "暂无分析计划"}
          </p>
        </div>
      )}
    </div>
  );
}

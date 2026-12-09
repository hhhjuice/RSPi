import type { PlanStep } from "@rspi/protocol";
import { memo, useId, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { dispatchRows } from "@/chat/tool-data";
import { AlertCircle, Check, ChevronRight } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { EXECUTOR_LABELS } from "@/dialogs/plan-confirm-card";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { TaskSelector } from "./task-selector";

export const statusLabels: Record<string, string> = {
  draft: "草案", approved: "已批准", pending: "待执行", running: "进行中",
  done: "已完成", failed: "失败", skipped: "已跳过", cancelled: "已取消",
};

const NODE_W = 96, NODE_H = 36, COL_STEP = 136, ROW_STEP = 48, PAD = 4;

const nodeColors = (s: string) => {
  const c = s === "running" ? "var(--primary)" : s === "done" ? "var(--success)" : s === "failed" ? "var(--destructive)" : null;
  return { fill: "var(--surface)", stroke: c ?? "var(--border-strong)", text: c ?? "var(--foreground)" };
};

function StepStatus({ status }: { status: string }) {
  if (status === "running") return <span role="img" aria-label={statusLabels.running} title={statusLabels.running} className="inline-flex size-6 shrink-0 items-center justify-center"><span className="size-2 rounded-full bg-primary" /></span>;
  if (status === "done") return <Check aria-label={statusLabels.done} title={statusLabels.done} className="text-success" />;
  if (status === "failed") return <AlertCircle aria-label={statusLabels.failed} title={statusLabels.failed} className="text-destructive" />;
  return status === "skipped" || status === "cancelled" ? <span className="shrink-0 text-sm text-muted-foreground">{statusLabels[status]}</span> : null;
}

export function layoutPlanDag(steps: readonly PlanStep[]) {
  const indeg = new Map<string, number>(), out = new Map<string, string[]>(), levels = new Map<string, number>();
  for (const s of steps) { indeg.set(s.id, 0); out.set(s.id, []); }
  for (const s of steps) {
    for (const dep of s.dependsOn ?? []) {
      if (indeg.has(dep) && dep !== s.id) { indeg.set(s.id, indeg.get(s.id)! + 1); out.get(dep)!.push(s.id); }
    }
  }
  const q: string[] = [];
  for (const [id, d] of indeg) if (d === 0) { q.push(id); levels.set(id, 0); }
  for (let i = 0; i < q.length; i++) {
    const u = q[i], next = levels.get(u)! + 1;
    for (const v of out.get(u)!) {
      if ((levels.get(v) ?? 0) < next) levels.set(v, next);
      const nd = indeg.get(v)! - 1;
      indeg.set(v, nd);
      if (nd === 0) q.push(v);
    }
  }
  if (levels.size < steps.length) {
    let base = levels.size ? Math.max(...levels.values()) : -1;
    for (const s of steps) {
      if (levels.has(s.id)) continue;
      let maxP = -1;
      for (const dep of s.dependsOn ?? []) if (levels.has(dep)) maxP = Math.max(maxP, levels.get(dep)!);
      const lvl = maxP >= 0 ? maxP + 1 : Math.max(0, base + 1);
      levels.set(s.id, lvl);
      base = Math.max(base, lvl);
    }
  }
  const counts = new Map<number, number>(), nodes = new Map<string, { x: number; y: number }>();
  for (const s of steps) {
    const lvl = levels.get(s.id) ?? 0, row = counts.get(lvl) ?? 0;
    counts.set(lvl, row + 1);
    nodes.set(s.id, { x: lvl * COL_STEP + PAD, y: row * ROW_STEP + PAD });
  }
  return { levels, nodes, width: Math.max(0, ...levels.values()) * COL_STEP + NODE_W + PAD * 2, height: Math.max(1, ...counts.values()) * ROW_STEP + 16 };
}

const DependencyGraph = memo(function DependencyGraph({ steps }: { steps: PlanStep[] }) {
  const marker = useId();
  const { nodes, width, height } = useMemo(() => layoutPlanDag(steps), [steps]);
  return (
    <div className="overflow-x-auto">
      <svg role="img" aria-label="步骤依赖关系图" width={width} height={height}>
        <defs><marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 Z" fill="var(--muted-foreground)" /></marker></defs>
        {steps.flatMap((step) =>
          (step.dependsOn ?? []).map((id) => {
            const from = nodes.get(id), to = nodes.get(step.id);
            if (!from || !to) return null;
            const x = from.x + NODE_W, y = from.y + NODE_H / 2, back = from.x >= to.x;
            const d = id === step.id
              ? `M${x - 16},${from.y} C${x + 8},${from.y - 16} ${x + 8},${from.y + NODE_H + 12} ${x - 16},${from.y + NODE_H}`
              : back || (from.y === to.y && to.x - from.x > COL_STEP)
                ? `M${from.x + NODE_W / 2},${from.y + NODE_H + 1} C${from.x + NODE_W / 2},${Math.max(from.y, to.y) + NODE_H + 24} ${to.x + NODE_W / 2},${Math.max(from.y, to.y) + NODE_H + 24} ${to.x + NODE_W / 2},${to.y + NODE_H + 3}`
                : `M${x},${y} C${x + 20},${y} ${to.x - 20},${to.y + NODE_H / 2} ${to.x - 4},${to.y + NODE_H / 2}`;
            return <path key={`${id}/${step.id}`} d={d} fill="none" stroke="var(--muted-foreground)" strokeWidth="1.25" strokeDasharray={back ? "4 3" : undefined} markerEnd={`url(#${marker})`} />;
          }),
        )}
        {steps.map((step) => {
          const { x, y } = nodes.get(step.id)!, c = nodeColors(step.status);
          return (
            <g key={step.id}>
              <title>{step.id} · {step.title}</title>
              <rect x={x} y={y} width={NODE_W} height={NODE_H} rx="12" fill={c.fill} stroke={c.stroke} strokeWidth="1.25" />
              <text x={x + NODE_W / 2} y={y + NODE_H / 2} textAnchor="middle" dominantBaseline="central" fontSize="14" fontWeight="500" fill={c.text}>
                {step.id.length > 9 ? `${step.id.slice(0, 8)}…` : step.id}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
});

export function PlanPanel({ projectId }: { projectId: string }) {
  const id = usePlanStore((s) => s.activeTaskId);
  const plan = usePlanStore((s) => (id ? s.plansByTaskId[id] : undefined));
  const status = usePlanStore((s) => s.tasks.find((t) => t.taskId === id)?.status);
  const live = useChatStore(useShallow((s) => Object.values(s.toolCalls).filter((c) => c.name === "dispatch" && c.status === "running").flatMap((c) => dispatchRows(c, id ?? undefined))));
  const eff = status ?? plan?.status;
  const trailing = plan && eff ? (eff === "failed" ? <span className="inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground"><AlertCircle className="text-destructive" />{statusLabels.failed}</span> : <Badge variant={eff === "running" ? "default" : eff === "done" ? "success" : "secondary"}>{statusLabels[eff] ?? eff}</Badge>) : undefined;

  return (
    <div className="panel-body">
      <TaskSelector projectId={projectId} trailing={trailing} />
      {plan ? (
        <>
          {plan.steps.length > 0 && <DependencyGraph steps={plan.steps} />}
          <ol className="flex flex-col gap-6">
            {plan.steps.map((step, i) => {
              const start = Date.parse(step.metrics?.startedAt ?? ""), stop = Date.parse(step.metrics?.endedAt ?? "");
              const prog = live.find((r) => r.stepId === step.id);
              const meta = [
                EXECUTOR_LABELS[step.executor] ?? step.executor,
                Number.isFinite(start) && Number.isFinite(stop) ? `${Math.max(0, (stop - start) / 1000).toLocaleString()} 秒` : null,
                step.metrics?.tokens != null ? `${step.metrics.tokens.toLocaleString()} token` : null,
                step.dependsOn?.length ? `前置 ${step.dependsOn.join("、")}` : null,
              ].filter(Boolean);
              const summary = prog?.summary || step.result?.summary;
              return (
                <li key={step.id} className="flex items-start gap-3">
                  <span className="w-8 shrink-0 text-lg font-semibold leading-6 text-muted-foreground tabular-nums">{i + 1}</span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="min-w-0 truncate text-base font-medium leading-6 text-foreground">{step.title}</h3>
                      <StepStatus status={prog?.status ?? step.status} />
                    </div>
                    {meta.length > 0 && <div className="text-sm text-muted-foreground tabular-nums">{meta.join(" · ")}</div>}
                    {summary && <p className="text-sm leading-relaxed text-muted-foreground">{summary}</p>}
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
                {plan.revisions.map((r, i) => <li key={i} className="text-sm text-muted-foreground"><div>{r.reason}</div><div className="tabular-nums">{r.at}</div></li>)}
              </ul>
            </details>
          )}
        </>
      ) : <p className="text-sm text-muted-foreground">{id ? "当前任务尚未生成执行计划" : "暂无分析计划"}</p>}
    </div>
  );
}

import { depsSatisfied } from "@rspi/core";
import type { Plan, PlanStep, SessionEntry } from "@rspi/protocol";

export function mainUsage(entries: readonly SessionEntry[], taskId: string) {
  let task: string | undefined, step: string | undefined, terminal = false, retiredChildTokens = 0, tokens = 0;
  const pending: Array<{ tokens: number; model: string }> = [], models = new Set<string>(), retiredChildModels = new Set<string>(), steps = new Map<string, { tokens: number; model: string }>();
  let prevSteps = new Map<string, PlanStep>();
  const add = (t: { tokens: number; model: string }) => { models.add(t.model); tokens += t.tokens; if (step) steps.set(step, { model: t.model, tokens: (steps.get(step)?.tokens ?? 0) + t.tokens }); };
  for (const e of entries) {
    if (e.type === "message") {
      const m = e.message;
      if (m.role === "user" && (terminal || !task)) { task = step = undefined; terminal = false; pending.length = 0; }
      if (m.role === "assistant" && m.usage) { const turn = { model: `${m.provider}/${m.model}`, tokens: m.usage.totalTokens }; if (!task) pending.push(turn); else if (task === taskId) add(turn); }
      continue;
    }
    if (e.type !== "custom" || (e.customType !== "rspi-task" && e.customType !== "rspi-plan")) continue;
    const d = e.data as Partial<Plan> | undefined; if (!d?.taskId) continue;
    if (task !== d.taskId) { task = d.taskId; step = undefined; terminal = false; if (task === taskId) pending.forEach(add); pending.length = 0; }
    if (d.status) terminal = ["done", "failed", "cancelled"].includes(d.status);
    if (task === taskId && d.steps) {
      const next = new Map(d.steps.map((s) => [s.id, s]));
      for (const [id, prev] of prevSteps) {
        const cur = next.get(id);
        if (!cur || (cur.status === "pending" && !cur.metrics && !cur.result && (prev.status !== "pending" || prev.metrics || prev.result))) {
          steps.delete(id);
          if (prev.executor !== "main" && prev.metrics) { retiredChildTokens += prev.metrics.tokens ?? 0; if (prev.metrics.model) retiredChildModels.add(prev.metrics.model); }
        }
      }
      prevSteps = next;
      step = (d.steps.find((s) => s.executor === "main" && s.status === "running") ?? d.steps.find((s) => s.executor === "main" && s.status === "pending" && depsSatisfied({ steps: d.steps! }, s)))?.id;
    }
  }
  return { tokens, models: [...models], steps, retiredChildTokens, retiredChildModels };
}

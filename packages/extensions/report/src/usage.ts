import type { Plan, PlanStep, SessionEntry } from "@rspi/protocol";

interface TurnUsage {
  tokens: number;
  model: string;
}
export function mainUsage(entries: readonly SessionEntry[], taskId: string) {
  let task: string | undefined,
    step: string | undefined,
    terminal = false;
  const pending: TurnUsage[] = [];
  const models = new Set<string>(),
    steps = new Map<string, { tokens: number; model: string }>();
  const retiredChildModels = new Set<string>();
  let previousSteps = new Map<string, PlanStep>();
  let retiredChildTokens = 0;
  let tokens = 0;
  function add(turn: TurnUsage) {
    models.add(turn.model);
    tokens += turn.tokens;
    if (step) steps.set(step, { model: turn.model, tokens: (steps.get(step)?.tokens ?? 0) + turn.tokens });
  }
  for (const entry of entries) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "user" && (terminal || !task)) {
        task = undefined;
        step = undefined;
        terminal = false;
        pending.length = 0;
      }
      if (message.role === "assistant" && message.usage) {
        const turn = { model: message.provider + "/" + message.model, tokens: message.usage.totalTokens };
        if (!task) pending.push(turn);
        else if (task === taskId) add(turn);
      }
      continue;
    }
    if (entry.type !== "custom" || !["rspi-task", "rspi-plan"].includes(entry.customType))
      continue;
    const data = entry.data as Partial<Plan> | undefined;
    if (!data?.taskId) continue;
    if (task !== data.taskId) {
      task = data.taskId;
      step = undefined;
      terminal = false;
      if (task === taskId) pending.forEach(add);
      pending.length = 0;
    }
    if (data.status) terminal = ["done", "failed", "cancelled"].includes(data.status);
    if (task === taskId && data.steps) {
      const nextSteps = new Map(data.steps.map((definition) => [definition.id, definition]));
      for (const [id, previous] of previousSteps) {
        const next = nextSteps.get(id);
        if (!next || (next.status === "pending" && !next.metrics && !next.result &&
          (previous.status !== "pending" || previous.metrics || previous.result))) {
          steps.delete(id);
          if (previous.executor !== "main" && previous.metrics) {
            retiredChildTokens += previous.metrics.tokens ?? 0;
            if (previous.metrics.model) retiredChildModels.add(previous.metrics.model);
          }
        }
      }
      previousSteps = nextSteps;
      const active = data.steps.find((s) => s.executor === "main" && s.status === "running");
      const ready = data.steps.find(
        (s) =>
          s.executor === "main" &&
          s.status === "pending" &&
          s.dependsOn.every((id) =>
            data.steps!.some((dep) => dep.id === id && ["done", "skipped"].includes(dep.status)),
          ),
      );
      step = active?.id ?? ready?.id;
    }
  }
  return { tokens, models: [...models], steps, retiredChildTokens, retiredChildModels };
}

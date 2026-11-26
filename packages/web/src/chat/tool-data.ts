import type { ToolCallState } from "@/stores/chat-store";

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function resultData(call: ToolCallState) {
  const payload = record(call.result ?? call.partialResult);
  return record(payload.details ?? payload);
}

export interface DispatchRow {
  agent: string;
  stepId?: string;
  status: string;
  summary?: string;
  tokens?: number;
}

export function dispatchRows(call: ToolCallState, taskId?: string): DispatchRow[] {
  const data = resultData(call);
  if (taskId && typeof data.taskId === "string" && data.taskId !== taskId) return [];
  const tasks = data.tasks ?? call.args.tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.map((item) => {
    const row = record(item);
    return {
      agent: typeof row.agent === "string" ? row.agent : "子任务",
      stepId: typeof row.stepId === "string" ? row.stepId : undefined,
      status: typeof row.status === "string" ? row.status : "pending",
      summary: typeof row.summary === "string" ? row.summary : undefined,
      tokens: typeof row.tokens === "number" ? row.tokens : undefined,
    };
  });
}

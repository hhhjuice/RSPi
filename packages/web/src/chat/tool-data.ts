import type { ToolCallState } from "@/stores/chat-store";

export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const resultData = (call: ToolCallState) => {
  const payload = record(call.result ?? call.partialResult);
  return record(payload.details ?? payload);
};

export interface DispatchRow { agent: string; stepId?: string; status: string; summary?: string; tokens?: number; }

export function dispatchRows(call: ToolCallState, taskId?: string): DispatchRow[] {
  const data = resultData(call);
  if (taskId && typeof data.taskId === "string" && data.taskId !== taskId) return [];
  const tasks = data.tasks ?? call.args.tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.map((item) => {
    const r = record(item);
    return {
      agent: typeof r.agent === "string" ? r.agent : "子任务",
      stepId: typeof r.stepId === "string" ? r.stepId : undefined,
      status: typeof r.status === "string" ? r.status : "pending",
      summary: typeof r.summary === "string" ? r.summary : undefined,
      tokens: typeof r.tokens === "number" ? r.tokens : undefined,
    };
  });
}

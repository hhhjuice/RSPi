import type { Plan, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";
import type { RestApi, TaskDetail, TaskSummary } from "@/protocol/rest";
import { currentRevision, reconcileRecord, reconcileRows, type ProjectRevision } from "./project-revision";

export interface ReportSummary { path: string; summary: string; artifacts?: string[]; }
export interface PlanStoreState {
  tasks: TaskSummary[]; activeTaskId: string | null;
  plansByTaskId: Record<string, Plan>; reportsByTaskId: Record<string, ReportSummary>;
  hydrateTasks(tasks: readonly TaskSummary[], revision?: ProjectRevision): void;
  setTaskDetail(detail: TaskDetail, revision?: ProjectRevision): void;
  applyEntry(entry: SessionEntry, revision?: ProjectRevision): void;
  setActiveTask(taskId: string | null): void;
  reset(): void;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const parseReport = (d: Record<string, unknown>): ReportSummary | undefined => typeof d.path !== "string" ? undefined : {
  path: d.path, summary: typeof d.summary === "string" ? d.summary : "",
  ...(Array.isArray(d.artifacts) ? { artifacts: d.artifacts.filter((p): p is string => typeof p === "string") } : {}),
};
const upsertTask = (tasks: TaskSummary[], next: TaskSummary, rev: ProjectRevision) => {
  const prev = tasks.find((t) => t.taskId === next.taskId);
  const acc = reconcileRecord(prev, next, rev);
  return !prev ? [acc, ...tasks] : acc === prev ? tasks : tasks.map((t) => (t === prev ? acc : t));
};

export const usePlanStore = create<PlanStoreState>((set) => ({
  tasks: [], activeTaskId: null, plansByTaskId: {}, reportsByTaskId: {},
  hydrateTasks: (tasks, rev) => set((s) => {
    const rows = reconcileRows(rev ? s.tasks : [], tasks, (t) => t.taskId, rev ?? currentRevision());
    return { tasks: rows, activeTaskId: rows.some((t) => t.taskId === s.activeTaskId) ? s.activeTaskId : (rows[0]?.taskId ?? null) };
  }),
  setTaskDetail: ({ taskId, goal, status, plan, manifest }, rev = currentRevision()) => {
    const report = isObj(manifest) && isObj(manifest.report) ? parseReport(manifest.report) : undefined;
    set((s) => ({
      tasks: upsertTask(s.tasks, { taskId, goal, status }, rev),
      reportsByTaskId: report ? { ...s.reportsByTaskId, [taskId]: reconcileRecord(s.reportsByTaskId[taskId], report, rev) } : s.reportsByTaskId,
      plansByTaskId: plan ? { ...s.plansByTaskId, [taskId]: reconcileRecord(s.plansByTaskId[taskId], plan, rev) } : s.plansByTaskId,
    }));
  },
  applyEntry: (entry, rev = currentRevision()) => {
    if (entry.type !== "custom" || !isObj(entry.data) || typeof entry.data.taskId !== "string") return;
    const { taskId, goal, status } = entry.data;
    if (entry.customType === "rspi-report") {
      const report = parseReport(entry.data);
      if (report) set((s) => ({ reportsByTaskId: { ...s.reportsByTaskId, [taskId]: reconcileRecord(s.reportsByTaskId[taskId], report, rev) } }));
      return;
    }
    if (typeof status !== "string" || (entry.customType !== "rspi-plan" && entry.customType !== "rspi-task")) return;
    const plan = entry.customType === "rspi-plan" ? (entry.data as unknown as Plan) : undefined;
    if (plan && !Array.isArray(plan.steps)) return;
    set((s) => ({
      activeTaskId: rev.order > 0 && (plan || status === "running") ? taskId : (s.activeTaskId ?? taskId),
      tasks: upsertTask(s.tasks, { taskId, goal: typeof goal === "string" ? goal : (s.tasks.find((t) => t.taskId === taskId)?.goal ?? taskId), status }, rev),
      plansByTaskId: plan ? { ...s.plansByTaskId, [taskId]: reconcileRecord(s.plansByTaskId[taskId], plan, rev) } : s.plansByTaskId,
    }));
  },
  setActiveTask: (activeTaskId) => set({ activeTaskId }),
  reset: () => set({ tasks: [], activeTaskId: null, plansByTaskId: {}, reportsByTaskId: {} }),
}));

export async function loadTaskDetail(api: Pick<RestApi, "getTask">, projectId: string, taskId: string, isCurrent: () => boolean) {
  const atReq = currentRevision();
  const detail = await api.getTask(projectId, taskId);
  if (isCurrent()) usePlanStore.getState().setTaskDetail(detail, atReq);
}

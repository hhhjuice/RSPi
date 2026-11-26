import type { Plan, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";
import type { RestApi, TaskDetail, TaskSummary } from "@/protocol/rest";

import { currentRevision, reconcileRecord, reconcileRows, type ProjectRevision } from "./project-revision";

export interface ReportSummary {
  path: string;
  summary: string;
  artifacts?: string[];
}

export interface PlanStoreState {
  tasks: TaskSummary[];
  activeTaskId: string | null;
  plansByTaskId: Record<string, Plan>;
  reportsByTaskId: Record<string, ReportSummary>;
  hydrateTasks(tasks: readonly TaskSummary[], revision?: ProjectRevision): void;
  setTaskDetail(detail: TaskDetail, revision?: ProjectRevision): void;
  applyEntry(entry: SessionEntry, revision?: ProjectRevision): void;
  setActiveTask(taskId: string | null): void;
  reset(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseReport(data: Record<string, unknown>): ReportSummary | undefined {
  if (typeof data.path !== "string") return;
  return {
    path: data.path,
    summary: typeof data.summary === "string" ? data.summary : "",
    ...(Array.isArray(data.artifacts)
      ? { artifacts: data.artifacts.filter((path): path is string => typeof path === "string") }
      : {}),
  };
}

function upsertTask(tasks: TaskSummary[], next: TaskSummary, revision: ProjectRevision): TaskSummary[] {
  const previous = tasks.find(t => t.taskId === next.taskId);
  const accepted = reconcileRecord(previous, next, revision);
  if (!previous) return [accepted, ...tasks];
  return accepted === previous ? tasks : tasks.map(t => t === previous ? accepted : t);
}

export const usePlanStore = create<PlanStoreState>((set) => ({
  tasks: [],
  activeTaskId: null,
  plansByTaskId: {},
  reportsByTaskId: {},

  hydrateTasks(tasks, revision) {
    set(state => {
      const rows = reconcileRows(revision ? state.tasks : [], tasks, task => task.taskId, revision ?? currentRevision());
      return {
        tasks: rows,
        activeTaskId: rows.some(task => task.taskId === state.activeTaskId) ? state.activeTaskId : (rows[0]?.taskId ?? null),
      };
    });
  },

  setTaskDetail(detail, revision = currentRevision()) {
    const { taskId, goal, status, plan, manifest } = detail;
    const report = isObject(manifest) && isObject(manifest.report) ? parseReport(manifest.report) : undefined;
    set(state => ({
      tasks: upsertTask(state.tasks, { taskId, goal, status }, revision),
      reportsByTaskId: report
        ? { ...state.reportsByTaskId, [taskId]: reconcileRecord(state.reportsByTaskId[taskId], report, revision) }
        : state.reportsByTaskId,
      plansByTaskId: plan
        ? { ...state.plansByTaskId, [taskId]: reconcileRecord(state.plansByTaskId[taskId], plan, revision) }
        : state.plansByTaskId,
    }));
  },

  applyEntry(entry, revision = currentRevision()) {
    if (entry.type !== "custom" || !isObject(entry.data)) return;
    const { taskId, goal, status } = entry.data;
    if (typeof taskId !== "string") return;
    if (entry.customType === "rspi-report") {
      const report = parseReport(entry.data);
      if (report) set(state => ({
        reportsByTaskId: { ...state.reportsByTaskId, [taskId]: reconcileRecord(state.reportsByTaskId[taskId], report, revision) },
      }));
      return;
    }
    if (typeof status !== "string" || !["rspi-plan", "rspi-task"].includes(entry.customType)) return;
    const plan = entry.customType === "rspi-plan" ? entry.data as unknown as Plan : undefined;
    if (plan && !Array.isArray(plan.steps)) return;
    set(state => {
      const previous = state.tasks.find(t => t.taskId === taskId);
      const summary = { taskId, goal: typeof goal === "string" ? goal : previous?.goal ?? taskId, status };
      return {
        activeTaskId: revision.order > 0 && (plan || status === "running") ? taskId : state.activeTaskId ?? taskId,
        tasks: upsertTask(state.tasks, summary, revision),
        plansByTaskId: plan
          ? { ...state.plansByTaskId, [taskId]: reconcileRecord(state.plansByTaskId[taskId], plan, revision) }
          : state.plansByTaskId,
      };
    });
  },

  setActiveTask(taskId) {
    set({ activeTaskId: taskId });
  },

  reset() {
    set({
      tasks: [],
      activeTaskId: null,
      plansByTaskId: {},
      reportsByTaskId: {},
    });
  },
}));

export async function loadTaskDetail(api: Pick<RestApi, "getTask">, projectId: string, taskId: string, isCurrent: () => boolean) {
  const atRequest = currentRevision();
  const detail = await api.getTask(projectId, taskId);
  if (isCurrent()) usePlanStore.getState().setTaskDetail(detail, atRequest);
}

import type { Plan, SessionEntry } from "@rspi/protocol";
import { create } from "zustand";
import type { TaskDetail, TaskSummary } from "@/protocol/rest";

export interface ReportSummary {
  path: string;
  summary: string;
}

export interface PlanStoreState {
  tasks: TaskSummary[];
  activeTaskId: string | null;
  plansByTaskId: Record<string, Plan>;
  reportsByTaskId: Record<string, ReportSummary>;
  hydrateTasks(tasks: readonly TaskSummary[]): void;
  setTaskDetail(detail: TaskDetail): void;
  applyEntry(entry: SessionEntry): void;
  setActiveTask(taskId: string | null): void;
  reset(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function upsertTaskSummary(tasks: TaskSummary[], next: TaskSummary): TaskSummary[] {
  const index = tasks.findIndex((item) => item.taskId === next.taskId);
  if (index < 0) return [next, ...tasks];
  return tasks.map((item, i) => (i === index ? { ...item, ...next } : item));
}

export const usePlanStore = create<PlanStoreState>((set) => ({
  tasks: [],
  activeTaskId: null,
  plansByTaskId: {},
  reportsByTaskId: {},

  hydrateTasks(tasks) {
    set((state) => ({
      tasks: [...tasks],
      activeTaskId:
        state.activeTaskId && tasks.some((t) => t.taskId === state.activeTaskId)
          ? state.activeTaskId
          : (tasks[0]?.taskId ?? null),
    }));
  },

  setTaskDetail(detail) {
    set((state) => ({
      tasks: upsertTaskSummary(state.tasks, {
        taskId: detail.taskId,
        goal: detail.goal,
        status: detail.status,
      }),
      plansByTaskId: detail.plan
        ? { ...state.plansByTaskId, [detail.taskId]: detail.plan }
        : state.plansByTaskId,
    }));
  },

  applyEntry(entry) {
    if (entry.type !== "custom" || !isObject(entry.data)) return;
    if (entry.customType === "rspi-plan") {
      const data = entry.data as unknown as Plan;
      if (typeof data.taskId !== "string" || !Array.isArray(data.steps)) return;
      set((state) => ({
        activeTaskId: data.taskId,
        plansByTaskId: { ...state.plansByTaskId, [data.taskId]: data },
        tasks: upsertTaskSummary(state.tasks, {
          taskId: data.taskId,
          goal: data.goal,
          status: data.status,
        }),
      }));
    } else if (entry.customType === "rspi-task") {
      const taskId = entry.data.taskId;
      const status = entry.data.status;
      if (typeof taskId !== "string" || typeof status !== "string") return;
      set((state) => {
        const existing = state.tasks.find((item) => item.taskId === taskId);
        const existingPlan = state.plansByTaskId[taskId];
        return {
          activeTaskId: status === "running" ? taskId : (state.activeTaskId ?? taskId),
          tasks: upsertTaskSummary(state.tasks, {
            taskId,
            goal: existing?.goal ?? existingPlan?.goal ?? taskId,
            status,
          }),
        };
      });
    } else if (entry.customType === "rspi-report") {
      const taskId = entry.data.taskId;
      const path = entry.data.path;
      const summary = entry.data.summary;
      if (typeof taskId !== "string" || typeof path !== "string") return;
      set((state) => ({
        reportsByTaskId: {
          ...state.reportsByTaskId,
          [taskId]: {
            path,
            summary: typeof summary === "string" ? summary : "",
          },
        },
      }));
    }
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

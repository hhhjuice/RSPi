import { useEffect, useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ApiError, restApi } from "@/protocol/rest";
import { loadTaskDetail, usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { errorMessage } from "./use-resource";

export function TaskSelector({ projectId }: { projectId: string }) {
  const tasks = usePlanStore((s) => s.tasks);
  const taskId = usePlanStore((s) => s.activeTaskId);
  const setActive = usePlanStore((s) => s.setActiveTask);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!taskId) return;
    let active = true;
    setError("");
    void loadTaskDetail(
      restApi,
      projectId,
      taskId,
      () => active && useSessionStore.getState().activeProjectId === projectId,
    ).catch((reason) => {
      if (!active) return;
      const store = usePlanStore.getState();
      const hasCached = Boolean(store.plansByTaskId[taskId] || store.reportsByTaskId[taskId]);
      if (reason instanceof ApiError && reason.status === 404 && hasCached) return;
      setError(errorMessage(reason));
    });
    return () => {
      active = false;
    };
  }, [projectId, taskId]);

  return (
    <>
      {tasks.length > 0 && (
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-xs font-medium text-muted-foreground">分析任务</span>
          <div className="min-w-0 flex-1">
            <Select value={taskId ?? undefined} onValueChange={setActive}>
              <SelectTrigger aria-label="选择任务">
                <SelectValue placeholder="选择任务" />
              </SelectTrigger>
              <SelectContent>
                {tasks.map((task) => (
                  <SelectItem key={task.taskId} value={task.taskId}>
                    {task.goal}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </p>
      )}
    </>
  );
}

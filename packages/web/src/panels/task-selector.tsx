import { useEffect, useState } from "react";
import { useSessionStore } from "@/stores/session-store";
import { restApi } from "@/protocol/rest";
import { loadTaskDetail, usePlanStore } from "@/stores/plan-store";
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
      if (active) setError(errorMessage(reason));
    });
    return () => {
      active = false;
    };
  }, [projectId, taskId]);
  return (
    <>
      {tasks.length > 0 && (
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground shrink-0">任务</span>
          <select
            aria-label="选择任务"
            className="min-w-0 flex-1"
            value={taskId ?? ""}
            onChange={(e) => setActive(e.target.value)}
          >
            {tasks.map((task) => (
              <option key={task.taskId} value={task.taskId}>
                {task.goal} · {task.taskId}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

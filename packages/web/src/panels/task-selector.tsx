import { type ReactNode, useEffect, useState } from "react";
import { AlertCircle } from "@/components/icons";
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

export function TaskSelector({
  projectId,
  trailing,
}: {
  projectId: string;
  trailing?: ReactNode;
}) {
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

  if (tasks.length === 0 && !trailing && !error) return null;

  return (
    <div className="flex flex-col gap-3">
      {(tasks.length > 0 || trailing) && (
        <div className="panel-heading group">
          <div className="min-w-0 flex-1">
            {tasks.length > 0 && (
              <Select value={taskId ?? undefined} onValueChange={setActive}>
                <SelectTrigger
                  aria-label="选择任务"
                  className="-ml-2 h-10 w-auto max-w-full rounded-xl bg-transparent px-2 text-lg font-semibold tracking-tight text-foreground hover:bg-fill"
                >
                  <SelectValue placeholder="选择任务" />
                </SelectTrigger>
                <SelectContent align="start" className="w-auto min-w-[200px] max-w-[360px]">
                  {tasks.map((task) => (
                    <SelectItem key={task.taskId} value={task.taskId} title={task.goal}>
                      {task.goal}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          {trailing}
        </div>
      )}
      {error && (
        <div role="alert" className="flex items-center gap-2 text-sm text-muted-foreground">
          <AlertCircle className="text-destructive" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      )}
    </div>
  );
}

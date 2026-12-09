import { type ReactNode, useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ApiError, restApi } from "@/protocol/rest";
import { loadTaskDetail, usePlanStore } from "@/stores/plan-store";
import { useSessionStore } from "@/stores/session-store";
import { SettingsAlert } from "./settings-page";
import { errorMessage } from "./use-resource";

export function TaskSelector({ projectId, trailing }: { projectId: string; trailing?: ReactNode }) {
  const tasks = usePlanStore((s) => s.tasks);
  const taskId = usePlanStore((s) => s.activeTaskId);
  const setActive = usePlanStore((s) => s.setActiveTask);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!taskId) return;
    let active = true;
    setError("");
    void loadTaskDetail(restApi, projectId, taskId, () => active && useSessionStore.getState().activeProjectId === projectId).catch((r) => {
      if (!active) return;
      const st = usePlanStore.getState();
      if (!(r instanceof ApiError && r.status === 404 && (st.plansByTaskId[taskId] || st.reportsByTaskId[taskId]))) setError(errorMessage(r));
    });
    return () => { active = false; };
  }, [projectId, taskId]);

  if (!tasks.length && !trailing && !error) return null;
  return (
    <div className="flex flex-col gap-3">
      {(tasks.length > 0 || trailing) && (
        <div className="panel-heading group">
          <div className="min-w-0 flex-1">
            {tasks.length > 0 && (
              <Select value={taskId ?? undefined} onValueChange={setActive}>
                <SelectTrigger aria-label="选择任务" className="-ml-2 h-10 w-auto max-w-full rounded-xl bg-transparent px-2 text-lg font-semibold tracking-tight text-foreground hover:bg-fill"><SelectValue placeholder="选择任务" /></SelectTrigger>
                <SelectContent align="start" className="w-auto min-w-[200px] max-w-[360px]">{tasks.map((t) => <SelectItem key={t.taskId} value={t.taskId} title={t.goal}>{t.goal}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </div>
          {trailing}
        </div>
      )}
      {error && <SettingsAlert message={error} className="text-muted-foreground" />}
    </div>
  );
}

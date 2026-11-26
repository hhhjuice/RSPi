import {
  FolderPlus,
  MessageSquarePlus,
  PowerOff,
  RefreshCw,
  Satellite,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function SessionSidebar() {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectProject = useSessionStore((s) => s.selectProject);
  const registerProject = useSessionStore((s) => s.registerProject);
  const removeProject = useSessionStore((s) => s.removeProject);
  const createSession = useSessionStore((s) => s.createSession);
  const selectSession = useSessionStore((s) => s.selectSession);
  const closeSession = useSessionStore((s) => s.closeSession);
  const refreshSessions = useSessionStore((s) => s.refreshSessions);
  const activePendingCount = useUiRequestStore((s) => s.pendingDialogs.length);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [rootPath, setRootPath] = useState("");
  const [projectName, setProjectName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const handleRegister = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!rootPath.trim() || submitting) return;
    setSubmitting(true);
    try {
      const created = await registerProject(rootPath.trim(), projectName.trim() || undefined);
      if (created) {
        setRootPath("");
        setProjectName("");
        setRegisterOpen(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-border bg-surface">
      <div className="flex h-11 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Satellite className="h-3.5 w-3.5" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-foreground">RSPi</span>
        </div>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => setRegisterOpen(true)}
          title="登记工作区目录"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          登记项目
        </Button>
      </div>

      <div className="border-b border-border p-3 space-y-2">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>当前项目</span>
          {activeProject && (
            <button
              type="button"
              aria-label="移除当前项目"
              onClick={() => setRemoveConfirmOpen(true)}
              title="从列表移除项目（不删除本地文件）"
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive cursor-pointer"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>

        {projects.length > 0 ? (
          <Select
            value={activeProjectId ?? undefined}
            onValueChange={(value) => void selectProject(value)}
          >
            <SelectTrigger aria-label="选择项目">
              <SelectValue placeholder="选择工作区项目" />
            </SelectTrigger>
            <SelectContent>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={() => setRegisterOpen(true)}
          >
            <FolderPlus className="h-3.5 w-3.5" />
            登记首个项目目录
          </Button>
        )}

        {activeProject && (
          <div
            title={activeProject.rootPath}
            className="truncate font-mono text-[10px] text-muted-foreground"
          >
            {activeProject.rootPath}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          会话列表 ({sessions.length})
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            disabled={!activeProjectId}
            onClick={() => void refreshSessions()}
            aria-label="刷新会话列表"
          >
            <RefreshCw className="h-3 w-3" />
          </Button>
          <Button
            variant="secondary"
            size="xs"
            disabled={!activeProjectId}
            onClick={() => void createSession()}
          >
            <MessageSquarePlus className="h-3 w-3" />
            新建会话
          </Button>
        </div>
      </div>

      <nav aria-label="会话列表" className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
        {sessions.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-muted-foreground">
            {activeProjectId ? "暂无会话，点击上方「新建会话」开始。" : "请先登记或选择一个项目。"}
          </div>
        ) : (
          sessions.map((session) => {
            const isActive = session.id === activeSessionId;
            const pendingCount = isActive
              ? Math.max(session.state.pendingUiCount ?? 0, activePendingCount)
              : (session.state.pendingUiCount ?? 0);
            const isRunning = session.state.status === "running";
            const isLive = session.state.status !== "reclaimed";

            return (
              <div
                key={session.id}
                className={cn(
                  "group relative rounded-md border transition-colors",
                  isActive
                    ? "border-primary/40 bg-accent/60"
                    : "border-transparent hover:border-border hover:bg-surface-subtle",
                )}
              >
                <button
                  type="button"
                  onClick={() => void selectSession(session.id)}
                  className="flex w-full flex-col gap-1 px-2.5 py-2 text-left cursor-pointer"
                >
                  <div className="flex items-center gap-1.5 pr-5">
                    <span
                      title={
                        isRunning
                          ? "运行中"
                          : isLive
                            ? "活动空闲"
                            : "已休眠（只读）"
                      }
                      className={cn(
                        "h-2 w-2 shrink-0 rounded-full",
                        isRunning
                          ? "animate-pulse bg-emerald-500"
                          : isLive
                            ? "bg-sky-500"
                            : "bg-slate-300",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {session.name || `会话 ${session.id.slice(0, 8)}`}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                    <span className="font-mono">{formatShortTime(session.updatedAt)}</span>
                    <div className="flex items-center gap-1">
                      {pendingCount > 0 && (
                        <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                          <ShieldAlert className="h-2.5 w-2.5" />
                          待审批 {pendingCount}
                        </Badge>
                      )}
                    </div>
                  </div>
                </button>

                {isLive && (
                  <button
                    type="button"
                    aria-label={`关闭会话进程 ${session.name || session.id}`}
                    title="回收该会话的 RPC 子进程（保留历史记录）"
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeSession(session.id);
                    }}
                    className="absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 cursor-pointer"
                  >
                    <PowerOff className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })
        )}
      </nav>

      <Dialog open={removeConfirmOpen} onOpenChange={setRemoveConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认移除项目</DialogTitle>
            <DialogDescription>
              将从项目列表移除「{activeProject?.name}」并关闭其活动会话进程，本地目录与会话文件不会被删除。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setRemoveConfirmOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                if (!activeProject) return;
                setRemoveConfirmOpen(false);
                void removeProject(activeProject.id);
              }}
            >
              确认移除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>登记遥感工作区项目</DialogTitle>
            <DialogDescription>
              输入本机工作区目录的绝对路径，RSPi 将读取或创建该目录下的 .pi/sessions 与资产账本。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleRegister(e)} className="space-y-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">工作区绝对路径</label>
              <Input
                value={rootPath}
                onChange={(e) => setRootPath(e.target.value)}
                placeholder="输入工作区目录绝对路径，例如 /Users/you/rs-project"
                required
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">项目名称（可选）</label>
              <Input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="可选项目名称，默认使用目录名"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setRegisterOpen(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={!rootPath.trim() || submitting}>
                {submitting ? "登记中..." : "确认登记"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </aside>
  );
}

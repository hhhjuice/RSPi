import type { SessionListItem } from "@rspi/protocol";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Satellite,
  Search,
  Settings,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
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
import { PopoverMenu } from "@/components/ui/popover-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/stores/layout-store";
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
    : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function groupLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "更早";
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = date.getTime();
  const dayMs = 86_400_000;
  if (target >= todayStart) return "今天";
  if (target >= todayStart - dayMs) return "昨天";
  if (target >= todayStart - 6 * dayMs) return "近 7 天";
  return "更早";
}

function displaySessionTitle(session: SessionListItem): string {
  return session.name?.trim() || "新对话";
}

export interface SessionSidebarProps {
  width: number;
}

export function SessionSidebar({ width }: SessionSidebarProps) {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const mcpSummary = useSessionStore((s) => s.mcpSummary);
  const selectProject = useSessionStore((s) => s.selectProject);
  const registerProject = useSessionStore((s) => s.registerProject);
  const removeProject = useSessionStore((s) => s.removeProject);
  const createSession = useSessionStore((s) => s.createSession);
  const selectSession = useSessionStore((s) => s.selectSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const activePendingCount = useUiRequestStore((s) => s.pendingDialogs.length);

  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);
  const openSettings = useLayoutStore((s) => s.openSettings);

  const [query, setQuery] = useState("");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingSession, setDeletingSession] = useState<SessionListItem | null>(null);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [rootPath, setRootPath] = useState("");
  const [projectName, setProjectName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const { activeGroups, archivedList } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (item: SessionListItem) =>
      !q || displaySessionTitle(item).toLowerCase().includes(q) || item.id.toLowerCase().includes(q);
    const active = sessions.filter((s) => !s.archived && matches(s));
    const archived = sessions.filter((s) => Boolean(s.archived) && matches(s));

    const order = ["今天", "昨天", "近 7 天", "更早"];
    const buckets = new Map<string, SessionListItem[]>();
    for (const item of active) {
      const label = groupLabel(item.updatedAt);
      const list = buckets.get(label) ?? [];
      list.push(item);
      buckets.set(label, list);
    }
    const groups = order
      .map((label) => ({ label, items: buckets.get(label) ?? [] }))
      .filter((group) => group.items.length > 0);
    return { activeGroups: groups, archivedList: archived };
  }, [sessions, query]);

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

  const commitRename = async (sessionId: string) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next) return;
    const current = sessions.find((s) => s.id === sessionId);
    if (current?.name === next) return;
    await renameSession(sessionId, next);
  };

  const renderSessionRow = (session: SessionListItem) => {
    const isActive = session.id === activeSessionId;
    const isArchived = Boolean(session.archived);
    const pendingCount = isActive
      ? Math.max(session.state.pendingUiCount ?? 0, activePendingCount)
      : (session.state.pendingUiCount ?? 0);
    const isRunning = session.state.status === "running";
    const isEditing = renamingId === session.id;
    const title = displaySessionTitle(session);

    return (
      <div
        key={session.id}
        className={cn(
          "group relative rounded-xl transition-all duration-150",
          isActive
            ? "bg-surface shadow-card text-foreground"
            : "text-foreground/85 hover:bg-black/[0.04]",
        )}
      >
        {isEditing ? (
          <div className="px-2 py-1.5">
            <Input
              autoFocus
              aria-label="重命名对话"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRename(session.id);
                } else if (e.key === "Escape") {
                  setRenamingId(null);
                }
              }}
              onBlur={() => void commitRename(session.id)}
              className="h-7 rounded-lg px-2 text-[12.5px]"
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void selectSession(session.id)}
            className="flex w-full flex-col gap-0.5 px-2.5 py-2 pr-8 text-left cursor-pointer"
          >
            <div className="flex items-center gap-1.5">
              {isRunning && (
                <span
                  aria-label="分析进行中"
                  className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-[13px] leading-snug",
                  isActive ? "font-semibold text-foreground" : "font-medium",
                  isArchived && "text-muted-foreground",
                )}
              >
                {title}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-subtle-foreground">
              <span className="tabular-nums">{formatShortTime(session.updatedAt)}</span>
              {pendingCount > 0 && (
                <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                  <ShieldAlert className="h-2.5 w-2.5" />
                  待确认 {pendingCount}
                </Badge>
              )}
            </div>
          </button>
        )}

        {!isEditing && (
          <div className="absolute right-1.5 top-2">
            <button
              type="button"
              aria-label={`更多操作 ${title}`}
              aria-haspopup="menu"
              aria-expanded={menuSessionId === session.id}
              onClick={(e) => {
                e.stopPropagation();
                setMenuSessionId((current) => (current === session.id ? null : session.id));
              }}
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-lg text-muted-foreground transition-all hover:bg-black/[0.06] hover:text-foreground cursor-pointer",
                menuSessionId === session.id
                  ? "opacity-100 bg-black/[0.06]"
                  : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
              )}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>

            <PopoverMenu
              open={menuSessionId === session.id}
              onClose={() => setMenuSessionId(null)}
              items={[
                {
                  id: "rename",
                  label: "重命名",
                  icon: <Pencil className="h-3.5 w-3.5" />,
                  onSelect: () => {
                    setRenamingId(session.id);
                    setRenameDraft(session.name ?? "");
                  },
                },
                {
                  id: "archive",
                  label: isArchived ? "取消归档" : "归档对话",
                  icon: isArchived ? (
                    <ArchiveRestore className="h-3.5 w-3.5" />
                  ) : (
                    <Archive className="h-3.5 w-3.5" />
                  ),
                  onSelect: () => {
                    void archiveSession(session.id, !isArchived);
                  },
                },
                {
                  id: "delete",
                  label: "删除对话",
                  icon: <Trash2 className="h-3.5 w-3.5" />,
                  destructive: true,
                  onSelect: () => setDeletingSession(session),
                },
              ]}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col bg-background select-none"
    >
      {/* Top brand & collapse */}
      <div className="flex h-12 shrink-0 items-center justify-between px-3.5">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs">
            <Satellite className="h-3.5 w-3.5" />
          </div>
          <span className="text-[14px] font-semibold tracking-tight text-foreground">RSPi</span>
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => setRegisterOpen(true)}
            aria-label="登记项目"
            title="添加工作区项目"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={toggleSidebar}
            aria-label="收起侧边栏"
            title="收起侧边栏"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Workspace selector & New chat */}
      <div className="space-y-2.5 px-3 pb-3">
        <div className="flex items-center gap-1.5">
          {projects.length > 0 ? (
            <>
              <div className="min-w-0 flex-1" title={activeProject?.rootPath}>
                <Select
                  value={activeProjectId ?? undefined}
                  onValueChange={(value) => void selectProject(value)}
                >
                  <SelectTrigger aria-label="选择项目" className="h-8 bg-surface/90">
                    <SelectValue placeholder="选择项目" />
                  </SelectTrigger>
                  <SelectContent>
                    {projects.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {activeProject && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label="移除当前项目"
                  title="从列表移除当前项目"
                  onClick={() => setRemoveConfirmOpen(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="w-full justify-center"
              onClick={() => setRegisterOpen(true)}
            >
              <FolderPlus className="h-3.5 w-3.5" />
              添加首个项目
            </Button>
          )}
        </div>

        <Button
          variant="outline"
          size="sm"
          className="h-8 w-full justify-start gap-2 rounded-xl border-border bg-surface text-foreground shadow-card hover:bg-surface/90"
          disabled={!activeProjectId}
          onClick={() => void createSession()}
        >
          <Plus className="h-3.5 w-3.5 text-primary" />
          <span>新建对话</span>
        </Button>

        {sessions.length > 3 && (
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索对话…"
              aria-label="搜索对话"
              className="h-7.5 w-full rounded-lg bg-black/[0.045] pl-8 pr-2.5 text-[12.5px] text-foreground placeholder:text-subtle-foreground transition-colors focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
        )}
      </div>

      {/* Conversation list */}
      <nav aria-label="会话列表" className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 space-y-4">
        {activeGroups.length === 0 && archivedList.length === 0 ? (
          <div className="px-3 py-10 text-center text-[12.5px] leading-relaxed text-subtle-foreground">
            {!activeProjectId
              ? "添加或选择一个工作区开始分析"
              : query.trim()
                ? "没有匹配的对话"
                : "还没有对话，点击上方新建"}
          </div>
        ) : (
          <>
            {activeGroups.map((group) => (
              <div key={group.label} className="space-y-0.5">
                <div className="px-2.5 pb-1 text-[11px] font-medium text-subtle-foreground">
                  {group.label}
                </div>
                {group.items.map(renderSessionRow)}
              </div>
            ))}

            {archivedList.length > 0 && (
              <div className="pt-1">
                <button
                  type="button"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((open) => !open)}
                  className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-black/[0.04] hover:text-foreground cursor-pointer"
                >
                  {archivedExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  <Archive className="h-3 w-3" />
                  <span>已归档</span>
                  <span className="ml-auto tabular-nums text-[11px] text-subtle-foreground">
                    {archivedList.length}
                  </span>
                </button>
                {archivedExpanded && (
                  <div className="mt-1 space-y-0.5">{archivedList.map(renderSessionRow)}</div>
                )}
              </div>
            )}
          </>
        )}
      </nav>

      {/* Bottom Preferences trigger */}
      <div className="shrink-0 border-t border-border p-2.5">
        <button
          type="button"
          onClick={() => openSettings("model")}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-black/[0.045] hover:text-foreground cursor-pointer"
        >
          <Settings className="h-4 w-4 shrink-0" />
          <span className="flex-1 text-left">偏好设置</span>
          {mcpSummary && mcpSummary.total > 0 && (
            <span
              title={`MCP 在线 ${mcpSummary.online}/${mcpSummary.total}`}
              className={cn(
                "h-2 w-2 rounded-full",
                mcpSummary.online > 0 ? "bg-emerald-500" : "bg-amber-400",
              )}
            />
          )}
        </button>
      </div>

      {/* Delete session confirmation */}
      <Dialog
        open={Boolean(deletingSession)}
        onOpenChange={(open) => {
          if (!open) setDeletingSession(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除对话</DialogTitle>
            <DialogDescription>
              确定永久删除「{deletingSession ? displaySessionTitle(deletingSession) : ""}」？该对话的历史记录将被移除且无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDeletingSession(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                const target = deletingSession;
                setDeletingSession(null);
                if (target) void deleteSession(target.id);
              }}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Remove project confirmation */}
      <Dialog open={removeConfirmOpen} onOpenChange={setRemoveConfirmOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>移除项目</DialogTitle>
            <DialogDescription>
              将从列表中移除「{activeProject?.name}」，本机目录与项目数据不会被删除。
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

      {/* Register project dialog */}
      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>添加遥感工作区</DialogTitle>
            <DialogDescription>
              指定本机项目目录的绝对路径，用于管理该目录下的影像数据与分析对话。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleRegister(e)} className="space-y-3.5">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">项目目录路径</label>
              <Input
                value={rootPath}
                onChange={(e) => setRootPath(e.target.value)}
                placeholder="输入工作区目录绝对路径，例如 /Users/you/rs-project"
                required
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">显示名称（可选）</label>
              <Input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="可选项目名称，默认使用文件夹名"
              />
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setRegisterOpen(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={!rootPath.trim() || submitting}>
                {submitting ? "正在添加…" : "确认登记"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </aside>
  );
}

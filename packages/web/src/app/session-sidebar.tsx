import type { SessionListItem } from "@rspi/protocol";
import { useId, useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  Earth,
  FolderPlus,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GlassPanel } from "@/components/ui/glass-panel";
import { Input } from "@/components/ui/input";
import { PopoverMenu, type PopoverMenuItem } from "@/components/ui/popover-menu";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

function formatFullTime(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function displaySessionTitle(session: SessionListItem): string {
  return session.name?.trim() || "新对话";
}

export interface SessionSidebarProps {
  width?: number;
  variant?: "rail" | "drawer";
  onClose?: () => void;
  onSessionPicked?: () => void;
}

export function SessionSidebar({
  width,
  variant = "rail",
  onClose,
  onSessionPicked,
}: SessionSidebarProps) {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const mcpSummary = useSessionStore((s) => s.mcpSummary);
  const selectProject = useSessionStore((s) => s.selectProject);
  const registerProject = useSessionStore((s) => s.registerProject);
  const removeProject = useSessionStore((s) => s.removeProject);
  const startNewSession = useSessionStore((s) => s.startNewSession);
  const selectSession = useSessionStore((s) => s.selectSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const activePendingCount = useUiRequestStore((s) => s.pendingDialogs.length);

  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);
  const openSettings = useLayoutStore((s) => s.openSettings);

  const rootPathId = useId();
  const projectNameId = useId();

  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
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

  const { activeList, archivedList } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (item: SessionListItem) =>
      !q || displaySessionTitle(item).toLowerCase().includes(q) || item.id.toLowerCase().includes(q);
    return {
      activeList: sessions.filter((s) => !s.archived && matches(s)),
      archivedList: sessions.filter((s) => Boolean(s.archived) && matches(s)),
    };
  }, [sessions, query]);

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
  };

  const projectMenuItems: PopoverMenuItem[] = [
    ...projects.map((project) => ({
      id: `project-${project.id}`,
      label: project.name,
      icon:
        project.id === activeProjectId ? (
          <Check className="text-primary" />
        ) : (
          <span aria-hidden className="size-6" />
        ),
      onSelect: () => {
        if (project.id !== activeProjectId) void selectProject(project.id);
      },
    })),
    ...(activeProject
      ? [
          {
            id: "remove-project",
            label: "移除当前项目",
            icon: <Trash2 />,
            onSelect: () => setRemoveConfirmOpen(true),
          },
        ]
      : []),
    {
      id: "add-project",
      label: "添加项目",
      icon: <FolderPlus />,
      onSelect: () => setRegisterOpen(true),
    },
  ];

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
    const menuOpen = menuSessionId === session.id;
    const title = displaySessionTitle(session);

    return (
      <div
        key={session.id}
        data-active={menuOpen ? "true" : undefined}
        className={cn(
          "group relative rounded-xl transition-colors duration-150",
          isActive ? "active-session-row" : "hover:bg-fill",
        )}
      >
        {isEditing ? (
          <div className="flex h-10 items-center px-1">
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
              className="h-8 rounded-lg bg-surface-solid px-2"
            />
          </div>
        ) : (
          <button
            type="button"
            title={formatFullTime(session.updatedAt)}
            onClick={() => {
              void selectSession(session.id);
              onSessionPicked?.();
            }}
            className="flex h-10 w-full items-center px-3 pr-10 text-left text-sm cursor-pointer"
          >
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                isArchived ? "text-muted-foreground" : "text-foreground",
                isActive && "font-medium",
              )}
            >
              {title}
            </span>
          </button>
        )}

        {!isEditing && (pendingCount > 0 || isRunning) && (
          <span className="pointer-events-none absolute inset-y-0 right-2 flex w-8 items-center justify-center transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0 group-data-[active=true]:opacity-0">
            {pendingCount > 0 ? (
              <span
                role="img"
                aria-label={`待确认 ${pendingCount}`}
                className="text-sm font-medium tabular-nums text-primary"
              >
                {pendingCount}
              </span>
            ) : (
              <span role="img" aria-label="分析进行中" className="size-2 rounded-full bg-primary" />
            )}
          </span>
        )}

        {!isEditing && (
          <div className="absolute right-1 top-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`更多操作 ${title}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onMouseDown={(e) => {
                if (menuOpen) e.stopPropagation();
              }}
              onClick={(e) => {
                e.stopPropagation();
                setMenuSessionId((current) => (current === session.id ? null : session.id));
              }}
              className={cn("reveal", menuOpen && "bg-fill-strong text-foreground")}
            >
              <MoreHorizontal />
            </Button>

            <PopoverMenu
              open={menuOpen}
              onClose={() => setMenuSessionId(null)}
              items={[
                {
                  id: "rename",
                  label: "重命名",
                  icon: <Pencil />,
                  onSelect: () => {
                    setRenamingId(session.id);
                    setRenameDraft(session.name ?? "");
                  },
                },
                {
                  id: "archive",
                  label: isArchived ? "取消归档" : "归档对话",
                  icon: isArchived ? <ArchiveRestore /> : <Archive />,
                  onSelect: () => {
                    void archiveSession(session.id, !isArchived);
                  },
                },
                {
                  id: "delete",
                  label: "删除对话",
                  icon: <Trash2 />,
                  onSelect: () => setDeletingSession(session),
                },
              ]}
            />
          </div>
        )}
      </div>
    );
  };

  const sidebarContent = (
    <>
      {/* 品牌与按意图显示的头部操作 */}
      <div className="group flex h-16 shrink-0 items-center justify-between gap-2 pl-4 pr-2">
        <div className="flex min-w-0 items-center gap-2 text-foreground">
          <Earth className="text-primary" />
          <span className="text-lg font-semibold">RSPi</span>
        </div>
        <div className="flex shrink-0 items-center">
          {sessions.length > 3 && !searchOpen && (
            <Button
              variant="ghost"
              size="icon-sm"
              className={variant === "drawer" ? undefined : "reveal"}
              onClick={() => setSearchOpen(true)}
              aria-label="搜索对话"
            >
              <Search />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className={variant === "drawer" ? undefined : "reveal"}
            onClick={() => {
              if (variant === "drawer") onClose?.();
              else toggleSidebar();
            }}
            aria-label="收起侧边栏"
          >
            <PanelLeftClose />
          </Button>
        </div>
      </div>

      {/* 项目切换与新建对话 */}
      <div className="flex shrink-0 flex-col gap-2 px-2">
        <div className="relative">
          {projects.length > 0 ? (
            <button
              type="button"
              aria-label="选择项目"
              aria-haspopup="menu"
              aria-expanded={projectMenuOpen}
              title={activeProject?.rootPath}
              onMouseDown={(e) => {
                if (projectMenuOpen) e.stopPropagation();
              }}
              onClick={() => setProjectMenuOpen((open) => !open)}
              className="flex h-10 max-w-full items-center gap-1 rounded-xl px-2 text-base font-medium text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer"
            >
              <span className="truncate">{activeProject?.name ?? "选择项目"}</span>
              <ChevronDown className="text-muted-foreground" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setRegisterOpen(true)}
              className="flex h-10 items-center gap-2 rounded-xl px-2 text-base font-medium text-foreground transition-colors hover:bg-fill cursor-pointer"
            >
              <FolderPlus className="text-muted-foreground" />
              添加项目
            </button>
          )}
          <PopoverMenu
            open={projectMenuOpen}
            onClose={() => setProjectMenuOpen(false)}
            align="left"
            className="max-h-[60dvh] max-w-full overflow-y-auto overscroll-contain"
            items={projectMenuItems}
          />
        </div>

        <button
          type="button"
          disabled={!activeProjectId}
          onClick={() => {
            startNewSession();
            if (variant === "drawer") onClose?.();
          }}
          className={cn(
            "flex h-10 w-full items-center gap-2 rounded-xl px-2 text-sm font-medium text-foreground transition-colors hover:bg-fill disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer",
            activeProjectId && !activeSessionId && "bg-fill",
          )}
        >
          <Plus className="text-primary" />
          新建对话
        </button>

        {searchOpen && (
          <div className="flex h-10 items-center">
            <Input
              autoFocus
              type="search"
              aria-label="搜索对话"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearch();
                }
              }}
              onBlur={() => {
                if (!query.trim()) closeSearch();
              }}
              className="h-10 px-2"
            />
          </div>
        )}
      </div>

      {/* 会话列表 */}
      <nav aria-label="会话列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-4">
        {query.trim() && activeList.length === 0 && archivedList.length === 0 ? (
          <div className="flex h-10 items-center px-2 text-sm text-muted-foreground">没有匹配的对话</div>
        ) : (
          <div className="flex flex-col">
            {activeList.map(renderSessionRow)}

            {archivedList.length > 0 && (
              <div className="mt-4 flex flex-col">
                <button
                  type="button"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((open) => !open)}
                  className="flex h-10 w-full items-center gap-1 rounded-xl px-2 text-sm text-muted-foreground transition-colors hover:bg-fill hover:text-foreground cursor-pointer"
                >
                  <span>已归档</span>
                  <span className="tabular-nums">{archivedList.length}</span>
                  <ChevronDown
                    className={cn(
                      "transition-transform duration-150",
                      !archivedExpanded && "-rotate-90",
                    )}
                  />
                </button>
                {archivedExpanded && archivedList.map(renderSessionRow)}
              </div>
            )}
          </div>
        )}
      </nav>

      {/* 偏好设置 */}
      <div className="shrink-0 p-2">
        <button
          type="button"
          onClick={() => {
            if (variant === "drawer") onClose?.();
            openSettings("model");
          }}
          className="flex h-10 w-full items-center gap-2 rounded-xl px-2 text-sm text-foreground transition-colors hover:bg-fill cursor-pointer"
        >
          <Settings className="text-muted-foreground" />
          <span className="flex-1 text-left">偏好设置</span>
          {mcpSummary && mcpSummary.total > 0 && mcpSummary.online === 0 && (
            <span
              title={`MCP 在线 0/${mcpSummary.total}`}
              className="mr-2 size-2 rounded-full bg-muted-foreground"
            />
          )}
        </button>
      </div>

      {/* 删除对话确认 */}
      <Dialog
        open={Boolean(deletingSession)}
        onOpenChange={(open) => {
          if (!open) setDeletingSession(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除对话</DialogTitle>
            <DialogDescription>删除后无法恢复。</DialogDescription>
          </DialogHeader>
          <DialogBody>
            「{deletingSession ? displaySessionTitle(deletingSession) : ""}」将被永久删除。
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeletingSession(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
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

      {/* 移除项目确认 */}
      <Dialog open={removeConfirmOpen} onOpenChange={setRemoveConfirmOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>移除项目</DialogTitle>
            <DialogDescription>本机目录与项目数据不会被删除。</DialogDescription>
          </DialogHeader>
          <DialogBody>从列表移除「{activeProject?.name}」，本机文件保留。</DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setRemoveConfirmOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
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

      {/* 登记项目 */}
      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>添加项目</DialogTitle>
            <DialogDescription>指定本机项目目录的绝对路径。</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleRegister(e)} className="flex flex-col gap-6">
            <div className="flex flex-col gap-2">
              <label htmlFor={rootPathId} className="text-sm font-medium text-foreground">
                目录路径
              </label>
              <Input
                id={rootPathId}
                value={rootPath}
                onChange={(e) => setRootPath(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-col gap-2">
              <label htmlFor={projectNameId} className="text-sm font-medium text-foreground">
                名称
              </label>
              <Input
                id={projectNameId}
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setRegisterOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={!rootPath.trim() || submitting}>
                {submitting ? "正在添加…" : "确认登记"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );

  if (variant === "drawer") {
    return <aside className="flex h-full w-full flex-col select-none">{sidebarContent}</aside>;
  }

  return (
    <GlassPanel
      as="aside"
      style={width !== undefined ? { width } : undefined}
      className="animate-panel-rise flex h-full shrink-0 flex-col overflow-hidden rounded-3xl select-none"
    >
      {sidebarContent}
    </GlassPanel>
  );
}

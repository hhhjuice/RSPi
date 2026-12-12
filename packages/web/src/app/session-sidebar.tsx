import type { SessionListItem } from "@rspi/protocol";
import { useId, useMemo, useState } from "react";
import {
  Archive, ArchiveRestore, Check, ChevronDown, Earth, FolderPlus, MoreHorizontal,
  PanelLeftClose, Pencil, Plus, Search, Settings, Trash2,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { GlassPanel } from "@/components/ui/glass-panel";
import { Input } from "@/components/ui/input";
import { PopoverMenu, type PopoverMenuItem } from "@/components/ui/popover-menu";
import { SlidingIndicator } from "@/components/ui/sliding-indicator";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

const fmtTime = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? undefined : d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); };
const displayTitle = (s: SessionListItem) => s.name?.trim() || "新对话";

function ConfirmModal({ open, onClose, title, desc, body, confirmLabel, onConfirm }: {
  open: boolean; onClose: () => void; title: string; desc: string; body: string; confirmLabel: string; onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{desc}</DialogDescription></DialogHeader>
        <DialogBody>{body}</DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>取消</Button>
          <Button variant="destructive" onClick={() => { onClose(); onConfirm(); }}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface SessionSidebarProps { width?: number; variant?: "rail" | "drawer"; onClose?: () => void; onSessionPicked?: () => void; }

export function SessionSidebar({ width, variant = "rail", onClose, onSessionPicked }: SessionSidebarProps) {
  const projects = useSessionStore((s) => s.projects), activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions), activeSessionId = useSessionStore((s) => s.activeSessionId);
  const mcpSummary = useSessionStore((s) => s.mcpSummary), activePending = useUiRequestStore((s) => s.pendingDialogs.length);
  const actions = useSessionStore.getState();

  const rootPathId = useId(), projectNameId = useId();
  const [query, setQuery] = useState(""), [searchOpen, setSearchOpen] = useState(false), [projMenu, setProjMenu] = useState(false);
  const [archOpen, setArchOpen] = useState(false), [menuSid, setMenuSid] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null), [renameDraft, setRenameDraft] = useState("");
  const [deleting, setDeleting] = useState<SessionListItem | null>(null), [registerOpen, setRegisterOpen] = useState(false), [removeOpen, setRemoveOpen] = useState(false);
  const [rootPath, setRootPath] = useState(""), [projectName, setProjectName] = useState(""), [submitting, setSubmitting] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const { activeList, archivedList } = useMemo(() => {
    const q = query.trim().toLowerCase(), ok = (s: SessionListItem) => !q || displayTitle(s).toLowerCase().includes(q) || s.id.toLowerCase().includes(q);
    return { activeList: sessions.filter((s) => !s.archived && ok(s)), archivedList: sessions.filter((s) => Boolean(s.archived) && ok(s)) };
  }, [sessions, query]);

  const projItems: PopoverMenuItem[] = [
    ...projects.map((p) => ({
      id: `project-${p.id}`, label: p.name, icon: p.id === activeProjectId ? <Check className="text-primary" /> : <span aria-hidden className="size-6" />,
      onSelect: () => { if (p.id !== activeProjectId) void actions.selectProject(p.id); },
    })),
    ...(activeProject ? [{ id: "remove-project", label: "移除当前项目", icon: <Trash2 />, onSelect: () => setRemoveOpen(true) }] : []),
    { id: "add-project", label: "添加项目", icon: <FolderPlus />, onSelect: () => setRegisterOpen(true) },
  ];

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rootPath.trim() || submitting) return;
    setSubmitting(true);
    try { if (await actions.registerProject(rootPath.trim(), projectName.trim() || undefined)) { setRootPath(""); setProjectName(""); setRegisterOpen(false); } }
    finally { setSubmitting(false); }
  };

  const commitRename = async (sid: string) => {
    const next = renameDraft.trim(); setRenamingId(null);
    if (next && sessions.find((s) => s.id === sid)?.name !== next) await actions.renameSession(sid, next);
  };

  const renderRow = (s: SessionListItem) => {
    const isAct = s.id === activeSessionId, isArch = Boolean(s.archived), isEdit = renamingId === s.id, mOpen = menuSid === s.id;
    const pending = isAct ? Math.max(s.state.pendingUiCount ?? 0, activePending) : (s.state.pendingUiCount ?? 0), title = displayTitle(s);
    return (
      <div key={s.id} aria-current={isAct ? "true" : undefined} data-active={mOpen ? "true" : undefined} className={cn("group relative rounded-xl transition-colors duration-150", isAct ? "active-session-row" : "hover:bg-fill")}>
        {isEdit ? (
          <div className="flex h-10 items-center px-1">
            <Input autoFocus aria-label="重命名对话" value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void commitRename(s.id); } else if (e.key === "Escape") setRenamingId(null); }}
              onBlur={() => void commitRename(s.id)} className="h-8 rounded-lg bg-surface-solid px-2" />
          </div>
        ) : (
          <>
            <button type="button" title={fmtTime(s.updatedAt)} onClick={() => { void actions.selectSession(s.id); onSessionPicked?.(); }} className="flex h-10 w-full items-center px-3 pr-10 text-left text-sm cursor-pointer">
              <span className={cn("min-w-0 flex-1 truncate", isArch ? "text-muted-foreground" : "text-foreground", isAct && "font-medium")}>{title}</span>
            </button>
            {(pending > 0 || s.state.status === "running") && (
              <span className="pointer-events-none absolute inset-y-0 right-2 flex w-8 items-center justify-center transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0 group-data-[active=true]:opacity-0">
                {pending > 0 ? <span role="img" aria-label={`待确认 ${pending}`} className="text-sm font-medium tabular-nums text-primary">{pending}</span> : <span role="img" aria-label="分析进行中" className="size-2 rounded-full bg-primary" />}
              </span>
            )}
            <div className="absolute right-1 top-1">
              <Button variant="ghost" size="icon-sm" aria-label={`更多操作 ${title}`} aria-haspopup="menu" aria-expanded={mOpen}
                onMouseDown={(e) => mOpen && e.stopPropagation()} onClick={(e) => { e.stopPropagation(); setMenuSid((c) => (c === s.id ? null : s.id)); }}
                className={cn("reveal", mOpen && "bg-fill-strong text-foreground")}><MoreHorizontal /></Button>
              <PopoverMenu open={mOpen} onClose={() => setMenuSid(null)} items={[
                { id: "rename", label: "重命名", icon: <Pencil />, onSelect: () => { setRenamingId(s.id); setRenameDraft(s.name ?? ""); } },
                { id: "archive", label: isArch ? "取消归档" : "归档对话", icon: isArch ? <ArchiveRestore /> : <Archive />, onSelect: () => void actions.archiveSession(s.id, !isArch) },
                { id: "delete", label: "删除对话", icon: <Trash2 />, onSelect: () => setDeleting(s) },
              ]} />
            </div>
          </>
        )}
      </div>
    );
  };

  const content = (
    <>
      <div className="group flex h-16 shrink-0 items-center justify-between gap-2 pl-4 pr-2">
        <div className="flex min-w-0 items-center gap-2 text-foreground"><Earth className="text-primary" /><span className="text-lg font-semibold">RSPi</span></div>
        <div className="flex shrink-0 items-center">
          {sessions.length > 3 && !searchOpen && <Button variant="ghost" size="icon-sm" className={variant === "drawer" ? undefined : "reveal"} onClick={() => setSearchOpen(true)} aria-label="搜索对话"><Search /></Button>}
          <Button variant="ghost" size="icon-sm" className={variant === "drawer" ? undefined : "reveal"} onClick={onClose ?? useLayoutStore.getState().toggleSidebar} aria-label="收起侧边栏"><PanelLeftClose /></Button>
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-2 px-2">
        <div className="relative">
          {projects.length > 0 ? (
            <button type="button" aria-label="选择项目" aria-haspopup="menu" aria-expanded={projMenu} title={activeProject?.rootPath}
              onMouseDown={(e) => projMenu && e.stopPropagation()} onClick={() => setProjMenu((o) => !o)}
              className="flex h-10 max-w-full items-center gap-1 rounded-xl px-2 text-base font-medium text-foreground transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer">
              <span className="truncate">{activeProject?.name ?? "选择项目"}</span><ChevronDown className="text-muted-foreground" />
            </button>
          ) : (
            <button type="button" onClick={() => setRegisterOpen(true)} className="flex h-10 items-center gap-2 rounded-xl px-2 text-base font-medium text-foreground transition-colors hover:bg-fill cursor-pointer"><FolderPlus className="text-muted-foreground" />添加项目</button>
          )}
          <PopoverMenu open={projMenu} onClose={() => setProjMenu(false)} align="left" className="max-h-[60dvh] max-w-full overflow-y-auto overscroll-contain" items={projItems} />
        </div>
        <button type="button" disabled={!activeProjectId} onClick={() => { actions.startNewSession(); if (variant === "drawer") onClose?.(); }}
          className={cn("pressable flex h-10 w-full items-center gap-2 rounded-full bg-surface-solid px-3 text-sm font-medium text-foreground transition-colors hover:bg-fill-strong disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer", activeProjectId && !activeSessionId && "bg-fill")}>
          <Plus className="text-primary" />新建对话
        </button>
        {searchOpen && (
          <div className="flex h-10 items-center">
            <Input autoFocus type="search" aria-label="搜索对话" value={query} onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setSearchOpen(false); setQuery(""); } }}
              onBlur={() => { if (!query.trim()) { setSearchOpen(false); setQuery(""); } }} className="h-10 px-2" />
          </div>
        )}
      </div>

      <nav aria-label="会话列表" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 pt-4">
        {query.trim() && !activeList.length && !archivedList.length ? (
          <div className="flex h-10 items-center px-2 text-sm text-muted-foreground">没有匹配的对话</div>
        ) : (
          <div className="session-rows relative isolate flex flex-col">
            <SlidingIndicator selector='[aria-current="true"]' />
            {activeList.map(renderRow)}
            {archivedList.length > 0 && (
              <div className="mt-4 flex flex-col">
                <button type="button" aria-expanded={archOpen} onClick={() => setArchOpen((o) => !o)} className="flex h-10 w-full items-center gap-1 rounded-xl px-2 text-sm text-muted-foreground transition-colors hover:bg-fill hover:text-foreground cursor-pointer">
                  <span>已归档</span><span className="tabular-nums">{archivedList.length}</span>
                  <ChevronDown className={cn("transition-transform duration-150", !archOpen && "-rotate-90")} />
                </button>
                {archOpen && archivedList.map(renderRow)}
              </div>
            )}
          </div>
        )}
      </nav>

      <div className="shrink-0 p-2">
        <button type="button" onClick={() => { if (variant === "drawer") onClose?.(); useLayoutStore.getState().openSettings(); }}
          className="flex h-10 w-full items-center gap-2 rounded-xl px-2 text-sm text-foreground transition-colors hover:bg-fill cursor-pointer">
          <Settings className="text-muted-foreground" /><span className="flex-1 text-left">偏好设置</span>
          {mcpSummary && mcpSummary.total > 0 && mcpSummary.online === 0 && <span title={`MCP 在线 0/${mcpSummary.total}`} className="mr-2 size-2 rounded-full bg-muted-foreground" />}
        </button>
      </div>

      <ConfirmModal open={Boolean(deleting)} onClose={() => setDeleting(null)} title="删除对话" desc="删除后无法恢复。" body={`「${deleting ? displayTitle(deleting) : ""}」将被永久删除。`} confirmLabel="确认删除" onConfirm={() => deleting && void actions.deleteSession(deleting.id)} />
      <ConfirmModal open={removeOpen} onClose={() => setRemoveOpen(false)} title="移除项目" desc="本机目录与项目数据不会被删除。" body={`从列表移除「${activeProject?.name}」，本机文件保留。`} confirmLabel="确认移除" onConfirm={() => activeProject && void actions.removeProject(activeProject.id)} />

      <Dialog open={registerOpen} onOpenChange={setRegisterOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>添加项目</DialogTitle><DialogDescription>指定本机项目目录的绝对路径。</DialogDescription></DialogHeader>
          <form onSubmit={(e) => void handleRegister(e)} className="flex flex-col gap-6">
            {([["目录路径", rootPathId, rootPath, setRootPath, true], ["名称", projectNameId, projectName, setProjectName, false]] as const).map(([label, id, val, setVal, req]) => (
              <div key={id} className="flex flex-col gap-2">
                <label htmlFor={id} className="text-sm font-medium text-foreground">{label}</label>
                <Input id={id} value={val} onChange={(e) => setVal(e.target.value)} required={req} />
              </div>
            ))}
            <DialogFooter>
              <Button variant="secondary" onClick={() => setRegisterOpen(false)}>取消</Button>
              <Button type="submit" disabled={!rootPath.trim() || submitting}>{submitting ? "正在添加…" : "确认登记"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );

  if (variant === "drawer") return <aside className="flex h-full w-full flex-col select-none">{content}</aside>;
  return <GlassPanel as="aside" style={width !== undefined ? { width } : undefined} className="session-pane animate-panel-rise flex h-full shrink-0 flex-col overflow-hidden rounded-3xl select-none">{content}</GlassPanel>;
}

import { useEffect, type ReactNode } from "react";
import { Composer } from "@/chat/composer";
import { MessageList } from "@/chat/message-list";
import { AlertCircle, Archive, ArchiveRestore, PanelLeftOpen, PanelRightOpen, RefreshCw, ShieldAlert, WifiOff } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { InlineUiRequestList } from "@/dialogs/inline-ui-request";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import type { Stage } from "./app";
import { WelcomeHeader } from "./welcome-stage";

export interface ChatPaneProps { stage: Stage; openSidebar?: () => void; openWorkspace?: () => void; }

function TaskStatus({ running }: { running: boolean }) {
  const pending = useUiRequestStore((s) => s.pendingDialogs);
  const latest = pending.at(-1);
  const phase = useChatStore((s) => {
    if (!running) return null;
    const last = s.items.at(-1);
    if (last?.kind !== "assistant") return "思考中";
    const block = last.blocks.at(-1);
    if (last.blocks.some((b) => b.type === "toolCall" && s.toolCalls[b.toolCallId]?.status === "running")) return "执行中";
    return last.isStreaming && block?.type === "text" ? "回复中" : "思考中";
  });
  return (
    <div className="task-slot pointer-events-auto" data-visible={Boolean(running || latest)}>
      <div className="task-pill" role={running || latest ? "status" : undefined} data-pending={Boolean(latest)}>
        {latest ? (
          <button type="button" aria-label="查看待审批" className="flex h-full cursor-pointer items-center gap-2 rounded-full"
            onClick={() => useUiRequestStore.getState().openModal(latest.id)}>
            <ShieldAlert />{pending.length} 项待确认
          </button>
        ) : (
          <><span className="task-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>{running && phase}</>
        )}
      </div>
    </div>
  );
}

export function ChatPane({ stage, openSidebar, openWorkspace }: ChatPaneProps) {
  const projects = useSessionStore((s) => s.projects), activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions), activeSessionId = useSessionStore((s) => s.activeSessionId);
  const draftSessionId = useSessionStore((s) => s.draftSessionId), connectionStatus = useSessionStore((s) => s.connectionStatus);
  const sessionState = useSessionStore((s) => s.sessionState), slashCommands = useSessionStore((s) => s.slashCommands);
  const draftPermissionMode = useSessionStore((s) => s.draftPermissionMode), draftFocusRevision = useSessionStore((s) => s.draftFocusRevision);
  const lastError = useSessionStore((s) => s.lastError), pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const fileReference = useWorkspaceStore((s) => s.fileReference);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const isWelcome = stage === "welcome", isArchived = Boolean(activeSession?.archived), isDraft = Boolean(activeProjectId) && !activeSessionId;

  useEffect(() => {
    if (!isArchived || !fileReference) return;
    useWorkspaceStore.setState({ fileReference: null });
    useUiRequestStore.getState().pushNotification("当前对话已归档，请先取消归档", "info");
  }, [isArchived, fileReference]);

  const actions = useSessionStore.getState(), running = !isArchived && sessionState?.status === "running";
  const notices: Array<{ key: string; icon: ReactNode; text: string; title?: string; label: string; aria?: string; onClick: () => void }> = [];
  if (activeProject?.needsTrust) notices.push({ key: "t", icon: <ShieldAlert className="text-muted-foreground" />, text: "需信任此项目", label: "信任项目", onClick: () => void actions.trustProject(activeProject.id, true) });
  if (lastError) notices.push({ key: "e", icon: <AlertCircle className="text-destructive" />, text: lastError, title: lastError, label: "关闭", aria: "关闭错误提示", onClick: () => actions.clearError() });
  const showTransient = !isArchived && (connectionStatus === "connecting" || connectionStatus === "reconnecting" || connectionStatus === "closed");

  return (
    <GlassPanel as="main" strength={isWelcome ? "none" : "default"} className={cn("flex flex-1 flex-col", isWelcome ? "welcome-pane min-w-0" : "chat-pane min-w-0 rounded-3xl")}>
      {isWelcome ? <WelcomeHeader /> : (
        <header className="flex h-16 shrink-0 items-center justify-between gap-4 px-8">
          <div className="flex min-w-0 items-center gap-3">
            {openSidebar && <Button variant="ghost" size="icon-sm" className="-ml-2" onClick={openSidebar} aria-label="展开侧边栏"><PanelLeftOpen /></Button>}
            <h1 className="truncate text-lg font-semibold text-foreground">{activeSession ? activeSession.name?.trim() || "新对话" : isDraft ? "新对话" : "RSPi"}</h1>
            {isArchived && <Badge variant="secondary">已归档</Badge>}
            {showTransient && (
              <span className="inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
                {connectionStatus === "closed" ? <><WifiOff />连接已断开</> : <><RefreshCw className="animate-spin" />{connectionStatus === "connecting" ? "连接中" : "重新连接中"}</>}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!isArchived && (connectionStatus === "closed" || connectionStatus === "reconnecting") && activeSessionId && <Button variant="link" size="xs" onClick={() => actions.reconnect()}>重连</Button>}
            {openWorkspace && <Button variant="ghost" size="icon-sm" className="-mr-2" onClick={openWorkspace} aria-label="展开工作面板"><PanelRightOpen /></Button>}
          </div>
        </header>
      )}
      {!isWelcome && <MessageList readOnly={isArchived}>{!isArchived && pendingDialogs.length > 0 ? <InlineUiRequestList onRespond={actions.respondUi} /> : null}</MessageList>}

      <div className={isWelcome ? "mx-auto flex min-h-0 w-[min(720px,92vw)] flex-1 flex-col items-center justify-center gap-8 pb-20" : "shrink-0"}>
        {isWelcome && <h1 className="welcome-title select-none text-center text-display font-semibold text-foreground">今天想分析哪片区域？</h1>}
        {notices.length > 0 && (
          <GlassPanel strength={isWelcome ? "strong" : "none"} className={isWelcome ? "pointer-events-auto w-full rounded-2xl px-5 py-2" : "px-8"}>
            <div className={cn("mx-auto flex max-w-[720px] flex-col", isWelcome && "gap-1")}>
              {notices.map((n) => (
                <div key={n.key} className="flex min-h-10 items-center gap-2 text-sm text-foreground">
                  {n.icon}<span title={n.title} className="min-w-0 flex-1 truncate">{n.text}</span>
                  <Button variant="link" size="xs" className="px-0" aria-label={n.aria} onClick={n.onClick}>{n.label}</Button>
                </div>
              ))}
            </div>
          </GlassPanel>
        )}
        {((!isWelcome && !isArchived) || pendingDialogs.length > 0) && <TaskStatus running={running} />}
        {isArchived && activeSession ? (
          <div className="shrink-0 px-8 pb-6 pt-2">
            <div className="mx-auto flex max-w-[720px] items-center justify-between gap-4 rounded-2xl bg-fill px-5 py-4">
              <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"><Archive className="shrink-0" /><span className="truncate">此对话已归档，无法继续交互</span></div>
              <Button size="sm" variant="secondary" onClick={() => void actions.archiveSession(activeSession.id, false)}><ArchiveRestore />取消归档</Button>
            </div>
          </div>
        ) : (
          <Composer variant={isWelcome ? "floating" : "docked"} isRunning={running} isDormant={!isArchived && connectionStatus === "dormant"}
            disabled={!activeProjectId} projectId={activeProjectId} sessionId={activeSessionId} draftSessionId={draftSessionId} focusTrigger={draftFocusRevision}
            currentModel={sessionState?.model ?? null} thinkingLevel={sessionState?.thinkingLevel} availableThinkingLevels={sessionState?.availableThinkingLevels}
            permissionMode={activeSessionId ? (sessionState?.permissionMode ?? "default") : draftPermissionMode} contextUsage={sessionState?.contextUsage}
            slashCommands={slashCommands} allowReferenceFiles={isWelcome} onSelectModel={(p, m) => actions.selectModel(p, m)}
            onSelectThinkingLevel={(l) => actions.setThinkingLevel(l)} onSelectPermissionMode={(m) => actions.setPermissionMode(m)}
            onSend={(i) => actions.sendPrompt(i)} onCompact={(c) => actions.compactSession(c)} onAbort={actions.abortRun} />
        )}
      </div>
    </GlassPanel>
  );
}

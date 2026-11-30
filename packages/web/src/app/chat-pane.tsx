import { useEffect } from "react";
import { Composer } from "@/chat/composer";
import { MessageList } from "@/chat/message-list";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { InlineUiRequestList } from "@/dialogs/inline-ui-request";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import type { Stage } from "./use-stage";
import { WelcomeHeader, WelcomeStarters } from "./welcome-stage";

export interface ChatPaneProps {
  stage: Stage;
  attachments: string[];
  onRemoveAttachment: (assetId: string) => void;
  onAttachmentsSent: (assetIds: readonly string[]) => void;
  onOpenAsset?: (assetId: string) => void;
  onReferenceAsset: (assetId: string) => void;
}

export function ChatPane({
  stage,
  attachments,
  onRemoveAttachment,
  onAttachmentsSent,
  onOpenAsset,
  onReferenceAsset,
}: ChatPaneProps) {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const draftSessionId = useSessionStore((s) => s.draftSessionId);
  const connectionStatus = useSessionStore((s) => s.connectionStatus);
  const sessionState = useSessionStore((s) => s.sessionState);
  const slashCommands = useSessionStore((s) => s.slashCommands);
  const draftPermissionMode = useSessionStore((s) => s.draftPermissionMode);
  const draftFocusRevision = useSessionStore((s) => s.draftFocusRevision);
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const trustProject = useSessionStore((s) => s.trustProject);
  const reconnect = useSessionStore((s) => s.reconnect);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const compactSession = useSessionStore((s) => s.compactSession);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const selectModel = useSessionStore((s) => s.selectModel);
  const setThinkingLevel = useSessionStore((s) => s.setThinkingLevel);
  const setPermissionMode = useSessionStore((s) => s.setPermissionMode);
  const abortRun = useSessionStore((s) => s.abortRun);
  const respondUi = useSessionStore((s) => s.respondUi);
  const pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const openModal = useUiRequestStore((s) => s.openModal);

  const sidebarCollapsed = useLayoutStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);
  const workspaceCollapsed = useLayoutStore((s) => s.workspaceCollapsed);
  const toggleWorkspace = useLayoutStore((s) => s.toggleWorkspace);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const isWelcome = stage === "welcome";
  const isArchived = Boolean(activeSession?.archived);
  const isDraft = Boolean(activeProjectId) && !activeSessionId;
  const fileReference = useWorkspaceStore((s) => s.fileReference);

  useEffect(() => {
    if (!isArchived || !fileReference) return;
    useWorkspaceStore.setState({ fileReference: null });
    useUiRequestStore.getState().pushNotification("当前对话已归档，请先取消归档", "info");
  }, [isArchived, fileReference]);
  const latestPendingDialog = pendingDialogs.at(-1);
  const isRunning = !isArchived && sessionState?.status === "running";
  const isDormant = !isArchived && connectionStatus === "dormant";
  const needsTrust = Boolean(activeProject?.needsTrust);
  const hasNotices = Boolean(latestPendingDialog) || needsTrust || Boolean(lastError);

  const showTransientStatus =
    !isArchived &&
    (connectionStatus === "connecting" ||
      connectionStatus === "reconnecting" ||
      connectionStatus === "closed");

  const handlePrefillPrompt = (text: string) => {
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: `starter-${Date.now()}`,
      method: "set_editor_text",
      text,
    });
  };

  return (
    <GlassPanel
      as="main"
      strength={isWelcome ? "none" : "default"}
      className={cn(
        "flex flex-1 flex-col",
        isWelcome ? "min-w-0" : "animate-panel-rise min-w-[400px] overflow-hidden rounded-3xl",
      )}
    >
      {isWelcome ? (
        <WelcomeHeader />
      ) : (
        <header className="flex h-16 shrink-0 items-center justify-between gap-4 px-8">
          <div className="flex min-w-0 items-center gap-3">
            {sidebarCollapsed && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-ml-2"
                onClick={toggleSidebar}
                aria-label="展开侧边栏"
              >
                <PanelLeftOpen />
              </Button>
            )}
            <h1 className="truncate text-lg font-semibold text-foreground">
              {activeSession ? activeSession.name?.trim() || "新对话" : isDraft ? "新对话" : "RSPi"}
            </h1>
            {isArchived && <Badge variant="secondary">已归档</Badge>}
            {showTransientStatus && (
              <span className="inline-flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
                {connectionStatus === "closed" ? (
                  <>
                    <WifiOff />
                    连接已断开
                  </>
                ) : (
                  <>
                    <RefreshCw className="animate-spin" />
                    {connectionStatus === "connecting" ? "连接中" : "重新连接中"}
                  </>
                )}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!isArchived &&
              (connectionStatus === "closed" || connectionStatus === "reconnecting") &&
              activeSessionId && (
                <Button variant="link" size="xs" onClick={reconnect}>
                  重连
                </Button>
              )}
            {workspaceCollapsed && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-mr-2"
                onClick={toggleWorkspace}
                aria-label="展开工作面板"
              >
                <PanelRightOpen />
              </Button>
            )}
          </div>
        </header>
      )}

      {!isWelcome && (
        <MessageList
          readOnly={isArchived}
          onOpenAsset={onOpenAsset}
          onStarterSelect={isArchived ? undefined : handlePrefillPrompt}
        >
          {!isArchived && pendingDialogs.length > 0 ? <InlineUiRequestList onRespond={respondUi} /> : null}
        </MessageList>
      )}

      {/* 保持同一个输入框实例，首次发送切换舞台时保留草稿与上传状态。 */}
      <div
        className={isWelcome
          ? "mx-auto flex min-h-0 w-[min(720px,92vw)] flex-1 flex-col items-center justify-center gap-8 pb-20"
          : "shrink-0"}
      >
        {isWelcome && (
          <h1 className="select-none text-center text-display font-semibold text-foreground">
            今天想分析哪片区域？
          </h1>
        )}

        {hasNotices && (
          <GlassPanel
            strength={isWelcome ? "strong" : "none"}
            className={isWelcome ? "pointer-events-auto w-full rounded-2xl px-5 py-2" : "px-8"}
          >
            <div className={cn("mx-auto flex max-w-[720px] flex-col", isWelcome && "gap-1")}>
              {latestPendingDialog && (
                <div className="flex h-10 items-center gap-2 text-sm text-foreground">
                  <ShieldAlert className="text-muted-foreground" />
                  <span role="status" className="min-w-0 flex-1 truncate">
                    {pendingDialogs.length} 项待确认
                  </span>
                  <Button
                    variant="link"
                    size="xs"
                    className="px-0"
                    onClick={() => openModal(latestPendingDialog.id)}
                  >
                    查看待审批
                  </Button>
                </div>
              )}

              {activeProject && needsTrust && (
                <div className="flex h-10 items-center gap-2 text-sm text-foreground">
                  <ShieldAlert className="text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">需信任此项目</span>
                  <Button
                    variant="link"
                    size="xs"
                    className="px-0"
                    onClick={() => void trustProject(activeProject.id, true)}
                  >
                    信任项目
                  </Button>
                </div>
              )}

              {lastError && (
                <div className="flex min-h-10 items-center gap-2 text-sm text-foreground">
                  <AlertCircle className="text-destructive" />
                  <span className="min-w-0 flex-1 truncate" title={lastError}>
                    {lastError}
                  </span>
                  <Button
                    variant="link"
                    size="xs"
                    className="px-0"
                    aria-label="关闭错误提示"
                    onClick={clearError}
                  >
                    关闭
                  </Button>
                </div>
              )}
            </div>
          </GlassPanel>
        )}

        {isArchived && activeSession ? (
          <div className="shrink-0 px-8 pb-6 pt-2">
            <div className="mx-auto flex max-w-[720px] items-center justify-between gap-4 rounded-2xl bg-fill px-5 py-4">
              <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                <Archive className="shrink-0" />
                <span className="truncate">此对话已归档，无法继续交互</span>
              </div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void archiveSession(activeSession.id, false)}
              >
                <ArchiveRestore />
                取消归档
              </Button>
            </div>
          </div>
        ) : (
          <Composer
            variant={isWelcome ? "floating" : "docked"}
            isRunning={isRunning}
            isDormant={isDormant}
            disabled={!activeProjectId}
            projectId={activeProjectId}
            sessionId={activeSessionId}
            draftSessionId={draftSessionId}
            focusTrigger={draftFocusRevision}
            currentModel={sessionState?.model ?? null}
            thinkingLevel={sessionState?.thinkingLevel}
            availableThinkingLevels={sessionState?.availableThinkingLevels}
            permissionMode={activeSessionId ? (sessionState?.permissionMode ?? "default") : draftPermissionMode}
            contextUsage={sessionState?.contextUsage}
            slashCommands={slashCommands}
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
            onReferenceAsset={isWelcome ? onReferenceAsset : undefined}
            onSelectModel={(provider, modelId) => selectModel(provider, modelId)}
            onSelectThinkingLevel={(level) => setThinkingLevel(level)}
            onSelectPermissionMode={(mode) => setPermissionMode(mode)}
            onSend={async (input) => {
              const ok = await sendPrompt(input);
              if (ok && input.attachments?.length) onAttachmentsSent(input.attachments);
              return ok;
            }}
            onCompact={(instructions) => compactSession(instructions)}
            onAbort={abortRun}
          />
        )}

        {isWelcome && <WelcomeStarters disabled={!activeProjectId} onSelect={handlePrefillPrompt} />}
      </div>
    </GlassPanel>
  );
}

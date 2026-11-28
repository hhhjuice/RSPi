import { Composer } from "@/chat/composer";
import { MessageList } from "@/chat/message-list";
import {
  AlertCircle,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { InlineUiRequestList } from "@/dialogs/inline-ui-request";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

export interface ChatPaneProps {
  attachments: string[];
  onRemoveAttachment: (assetId: string) => void;
  onAttachmentsSent: (assetIds: readonly string[]) => void;
  onOpenAsset?: (assetId: string) => void;
}

export function ChatPane({
  attachments,
  onRemoveAttachment,
  onAttachmentsSent,
  onOpenAsset,
}: ChatPaneProps) {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const connectionStatus = useSessionStore((s) => s.connectionStatus);
  const sessionState = useSessionStore((s) => s.sessionState);
  const slashCommands = useSessionStore((s) => s.slashCommands);
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const trustProject = useSessionStore((s) => s.trustProject);
  const reconnect = useSessionStore((s) => s.reconnect);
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
  const latestPendingDialog = pendingDialogs.at(-1);
  const isRunning = sessionState?.status === "running";
  const isDormant = connectionStatus === "dormant";
  const needsTrust = Boolean(activeProject?.needsTrust);
  const hasNotices = Boolean(latestPendingDialog) || needsTrust || Boolean(lastError);

  const showTransientStatus =
    connectionStatus === "connecting" ||
    connectionStatus === "reconnecting" ||
    connectionStatus === "closed";

  const handlePrefillPrompt = (text: string) => {
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: `starter-${Date.now()}`,
      method: "set_editor_text",
      text,
    });
  };

  return (
    <main className="flex min-w-[400px] flex-1 flex-col overflow-hidden rounded-3xl bg-surface">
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
            {activeSession ? activeSession.name?.trim() || "新对话" : "RSPi"}
          </h1>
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
          {(connectionStatus === "closed" || connectionStatus === "reconnecting") &&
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

      <MessageList onOpenAsset={onOpenAsset} onStarterSelect={handlePrefillPrompt}>
        <InlineUiRequestList onRespond={respondUi} />
      </MessageList>

      {hasNotices && (
        <div className="shrink-0 px-8">
          <div className="mx-auto flex max-w-[720px] flex-col">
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
        </div>
      )}

      <Composer
        isRunning={isRunning}
        isDormant={isDormant}
        disabled={!activeSessionId}
        projectId={activeProjectId}
        sessionId={activeSessionId}
        currentModel={sessionState?.model ?? null}
        thinkingLevel={sessionState?.thinkingLevel}
        availableThinkingLevels={sessionState?.availableThinkingLevels}
        permissionMode={sessionState?.permissionMode ?? "default"}
        contextUsage={sessionState?.contextUsage}
        slashCommands={slashCommands}
        attachments={attachments}
        onRemoveAttachment={onRemoveAttachment}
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
    </main>
  );
}

import {
  AlertCircle,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  X,
} from "lucide-react";
import { Composer } from "@/chat/composer";
import { MessageList } from "@/chat/message-list";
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
    <main className="flex min-w-0 flex-1 flex-col bg-surface">
      {/* Minimal Apple Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          {sidebarCollapsed && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7.5 w-7.5"
              onClick={toggleSidebar}
              aria-label="展开侧边栏"
              title="展开侧边栏"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </Button>
          )}
          <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
            {activeSession ? activeSession.name?.trim() || "新对话" : "RSPi 遥感分析"}
          </h1>
          {showTransientStatus && (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
              {connectionStatus === "closed" ? (
                <>
                  <WifiOff className="h-3 w-3" />
                  连接已断开
                </>
              ) : (
                <>
                  <RefreshCw className="h-3 w-3 animate-spin" />
                  {connectionStatus === "connecting" ? "连接中" : "重新连接中"}
                </>
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {(connectionStatus === "closed" || connectionStatus === "reconnecting") &&
            activeSessionId && (
              <Button variant="outline" size="xs" onClick={reconnect}>
                <RefreshCw className="h-3 w-3" />
                重连
              </Button>
            )}
          {workspaceCollapsed && (
            <Button
              variant="ghost"
              size="xs"
              onClick={toggleWorkspace}
              aria-label="展开工作面板"
              className="gap-1.5 text-muted-foreground"
            >
              <PanelRightOpen className="h-3.5 w-3.5" />
              工作区
            </Button>
          )}
        </div>
      </header>

      {latestPendingDialog && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-amber-200/80 bg-amber-50/75 px-4 py-2 text-xs text-amber-950">
          <span role="status" className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
            {pendingDialogs.length} 项待确认
          </span>
          <Button variant="warning" size="xs" onClick={() => openModal(latestPendingDialog.id)}>
            查看待审批
          </Button>
        </div>
      )}

      {activeProject?.needsTrust && (
        <div className="flex items-center justify-between gap-3 border-b border-amber-200/80 bg-amber-50/75 px-4 py-2 text-xs text-amber-950">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
            <span className="truncate">
              该项目包含本地工作区配置，信任后将在新对话中启用。
            </span>
          </div>
          <Button
            variant="warning"
            size="xs"
            onClick={() => void trustProject(activeProject.id, true)}
          >
            信任项目
          </Button>
        </div>
      )}

      {lastError && (
        <div className="flex items-center justify-between gap-2 border-b border-red-200/80 bg-red-50/75 px-4 py-2 text-xs text-red-800">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{lastError}</span>
          </div>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={clearError}
            className="rounded-full p-1 transition-colors hover:bg-red-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <MessageList onOpenAsset={onOpenAsset} onStarterSelect={handlePrefillPrompt}>
        <InlineUiRequestList onRespond={respondUi} />
      </MessageList>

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

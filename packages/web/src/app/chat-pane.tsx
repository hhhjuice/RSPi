import {
  AlertCircle,
  Minimize2,
  Play,
  RefreshCw,
  ShieldAlert,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { Composer } from "@/chat/composer";
import { MessageList } from "@/chat/message-list";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineUiRequestList } from "@/dialogs/inline-ui-request";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

function ConnectionBadge({ status }: { status: string }) {
  switch (status) {
    case "connected":
      return (
        <Badge variant="success">
          <Wifi className="h-3 w-3" />
          已连接
        </Badge>
      );
    case "connecting":
    case "reconnecting":
      return (
        <Badge variant="warning">
          <RefreshCw className="h-3 w-3 animate-spin" />
          {status === "connecting" ? "连接中" : "重连中"}
        </Badge>
      );
    case "dormant":
      return <Badge variant="secondary">已休眠（只读）</Badge>;
    case "closed":
      return (
        <Badge variant="destructive">
          <WifiOff className="h-3 w-3" />
          已断开
        </Badge>
      );
    default:
      return <Badge variant="outline">未选择会话</Badge>;
  }
}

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
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const trustProject = useSessionStore((s) => s.trustProject);
  const resumeSession = useSessionStore((s) => s.resumeSession);
  const reconnect = useSessionStore((s) => s.reconnect);
  const compactSession = useSessionStore((s) => s.compactSession);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const abortRun = useSessionStore((s) => s.abortRun);
  const respondUi = useSessionStore((s) => s.respondUi);

  const pendingDialogs = useUiRequestStore((s) => s.pendingDialogs);
  const activeModalId = useUiRequestStore((s) => s.activeModalId);
  const openModal = useUiRequestStore((s) => s.openModal);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const isRunning = sessionState?.status === "running";
  const isDormant = connectionStatus === "dormant";
  const hasHiddenPending = pendingDialogs.length > 0 && activeModalId === null;

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-4">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-foreground">
            {activeSession
              ? activeSession.name || `会话 ${activeSession.id.slice(0, 8)}`
              : "RSPi 遥感分析对话"}
          </h1>
          <ConnectionBadge status={connectionStatus} />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isDormant && activeSessionId && (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void resumeSession(activeSessionId)}
            >
              <Play className="h-3 w-3" />
              恢复会话
            </Button>
          )}
          {(connectionStatus === "closed" || connectionStatus === "reconnecting") &&
            activeSessionId && (
              <Button variant="outline" size="xs" onClick={reconnect}>
                <RefreshCw className="h-3 w-3" />
                重连
              </Button>
            )}
          {connectionStatus === "connected" && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => compactSession()}
              title="手动压缩上下文"
            >
              <Minimize2 className="h-3 w-3" />
              压缩上下文
            </Button>
          )}
        </div>
      </header>

      {activeProject?.needsTrust && (
        <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
            <span className="truncate">
              该项目有本地配置，信任后将在新打开的会话中加载。
            </span>
          </div>
          <Button
            variant="warning"
            size="xs"
            onClick={() => void trustProject(activeProject.id, true)}
          >
            信任此项目
          </Button>
        </div>
      )}

      {hasHiddenPending && (
        <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
            <span>
              当前会话有 <strong>{pendingDialogs.length}</strong> 项待处理的审批/确认请求。
            </span>
          </div>
          <Button
            variant="warning"
            size="xs"
            onClick={() => openModal(pendingDialogs[pendingDialogs.length - 1].id)}
          >
            打开审批弹窗
          </Button>
        </div>
      )}

      {lastError && (
        <div className="flex items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{lastError}</span>
          </div>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={clearError}
            className="rounded p-0.5 hover:bg-red-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <MessageList onOpenAsset={onOpenAsset}>
        <InlineUiRequestList onRespond={respondUi} />
      </MessageList>

      <Composer
        isRunning={isRunning}
        isDormant={isDormant}
        disabled={!activeSessionId}
        attachments={attachments}
        onRemoveAttachment={onRemoveAttachment}
        onSend={async (input) => {
          const ok = await sendPrompt(input);
          if (ok && input.attachments?.length) onAttachmentsSent(input.attachments);
          return ok;
        }}
        onAbort={abortRun}
      />
    </main>
  );
}

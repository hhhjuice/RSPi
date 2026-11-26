import { KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { UiRequestModal } from "@/dialogs/ui-request-modal";
import { useAssetStore } from "@/stores/asset-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { ChatPane } from "./chat-pane";
import { SessionSidebar } from "./session-sidebar";
import { StatusBar } from "./status-bar";
import { ToastHost } from "./toast-host";
import { WorkspacePanel, type WorkspaceTabId } from "./workspace-panel";

export interface AppProps {
  autoBootstrap?: boolean;
}

export function App({ autoBootstrap = true }: AppProps) {
  const bootstrap = useSessionStore((s) => s.bootstrap);
  const dispose = useSessionStore((s) => s.dispose);
  const respondUi = useSessionStore((s) => s.respondUi);
  const authRequired = useSessionStore((s) => s.authRequired);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const windowTitle = useUiRequestStore((s) => s.windowTitle);
  const selectAsset = useAssetStore((s) => s.selectAsset);

  const [activeTab, setActiveTab] = useState<WorkspaceTabId>("map");
  const [attachments, setAttachments] = useState<Array<{ assetId: string }>>([]);

  useEffect(() => {
    setAttachments([]);
  }, [activeProjectId, activeSessionId]);

  useEffect(() => {
    if (!autoBootstrap) return;
    void bootstrap();
    return () => {
      dispose();
    };
  }, [autoBootstrap, bootstrap, dispose]);

  useEffect(() => {
    if (windowTitle) document.title = windowTitle;
  }, [windowTitle]);

  const handleInsertAssetRef = (assetId: string) => {
    setAttachments((prev) => prev.some((attachment) => attachment.assetId === assetId)
      ? prev : [...prev, { assetId }]);
  };

  const handleRemoveAttachment = (assetId: string) => {
    setAttachments((prev) => prev.filter((attachment) => attachment.assetId !== assetId));
  };

  const handleAttachmentsSent = (assetIds: readonly string[]) => {
    const submitted = attachments.filter((attachment) => assetIds.includes(attachment.assetId));
    setAttachments((prev) => prev.filter((attachment) => !submitted.includes(attachment)));
  };

  const handleOpenAsset = (assetId: string) => {
    selectAsset(assetId);
    setActiveTab("assets");
  };

  if (authRequired) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6">
        <div className="max-w-md space-y-3 rounded-lg border border-border bg-surface p-6 shadow-sm">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <KeyRound className="h-4 w-4 text-primary" />
            <span>需要身份令牌（Token）访问</span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            当前 RSPi Web 服务已启用访问鉴权。请使用启动命令行输出的带令牌地址（例如{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
              /?token=YOUR_TOKEN
            </code>
            ）打开浏览器以换取安全会话 Cookie。
          </p>
          <Button size="sm" onClick={() => void bootstrap()}>
            重新检测连接
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <SessionSidebar />
        <ChatPane
          attachments={attachments.map((attachment) => attachment.assetId)}
          onRemoveAttachment={handleRemoveAttachment}
          onAttachmentsSent={handleAttachmentsSent}
          onOpenAsset={handleOpenAsset}
        />
        <WorkspacePanel
          activeTab={activeTab}
          onTabChange={setActiveTab}
          onInsertAssetRef={handleInsertAssetRef}
        />
      </div>
      <StatusBar />
      <UiRequestModal onRespond={respondUi} />
      <ToastHost />
    </div>
  );
}

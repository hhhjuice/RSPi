import { KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { UiRequestModal } from "@/dialogs/ui-request-modal";
import { useAssetStore } from "@/stores/asset-store";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { ChatPane } from "./chat-pane";
import { ResizeHandle } from "./resize-handle";
import { SessionSidebar } from "./session-sidebar";
import { SettingsModal } from "./settings-modal";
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

  const sidebarWidth = useLayoutStore((s) => s.sidebarWidth);
  const sidebarCollapsed = useLayoutStore((s) => s.sidebarCollapsed);
  const setSidebarWidth = useLayoutStore((s) => s.setSidebarWidth);
  const resetSidebarWidth = useLayoutStore((s) => s.resetSidebarWidth);
  const workspaceWidth = useLayoutStore((s) => s.workspaceWidth);
  const workspaceCollapsed = useLayoutStore((s) => s.workspaceCollapsed);
  const setWorkspaceWidth = useLayoutStore((s) => s.setWorkspaceWidth);
  const resetWorkspaceWidth = useLayoutStore((s) => s.resetWorkspaceWidth);
  const setWorkspaceCollapsed = useLayoutStore((s) => s.setWorkspaceCollapsed);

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
    setAttachments((prev) =>
      prev.some((attachment) => attachment.assetId === assetId)
        ? prev
        : [...prev, { assetId }],
    );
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
    setWorkspaceCollapsed(false);
    setActiveTab("assets");
  };

  if (authRequired) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-6">
        <div className="max-w-sm space-y-4 rounded-2xl border border-black/[0.08] bg-surface p-7 shadow-popover">
          <div className="flex items-center gap-2.5 text-[15px] font-semibold tracking-tight text-foreground">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent text-primary">
              <KeyRound className="h-4.5 w-4.5" />
            </div>
            <span>需要访问口令</span>
          </div>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            请使用启动时生成的专属访问链接（包含{" "}
            <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
              ?token=…
            </code>
            ）打开本页面，完成验证后即可进入工作台。
          </p>
          <Button size="sm" className="w-full" onClick={() => void bootstrap()}>
            重新验证
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-foreground">
      {!sidebarCollapsed && (
        <>
          <SessionSidebar width={sidebarWidth} />
          <ResizeHandle
            direction="right"
            label="调节左侧对话栏宽度"
            currentWidth={sidebarWidth}
            onResize={setSidebarWidth}
            onReset={resetSidebarWidth}
          />
        </>
      )}

      <ChatPane
        attachments={attachments.map((attachment) => attachment.assetId)}
        onRemoveAttachment={handleRemoveAttachment}
        onAttachmentsSent={handleAttachmentsSent}
        onOpenAsset={handleOpenAsset}
      />

      {!workspaceCollapsed && (
        <ResizeHandle
          direction="left"
          label="调节右侧工作面板宽度"
          currentWidth={workspaceWidth}
          onResize={setWorkspaceWidth}
          onReset={resetWorkspaceWidth}
        />
      )}

      <WorkspacePanel
        width={workspaceWidth}
        collapsed={workspaceCollapsed}
        onCollapsedChange={setWorkspaceCollapsed}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onInsertAssetRef={handleInsertAssetRef}
      />

      <SettingsModal />
      <UiRequestModal onRespond={respondUi} />
      <ToastHost />
    </div>
  );
}

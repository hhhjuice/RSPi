import { useEffect, useRef, useState } from "react";
import { OceanBackdrop } from "@/backdrop/ocean-backdrop";
import { KeyRound } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { UiRequestModal } from "@/dialogs/ui-request-modal";
import { subscribeSystemTheme } from "@/stores/appearance-store";
import { useAssetStore } from "@/stores/asset-store";
import { fitWorkspaceWidth, useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { ChatPane } from "./chat-pane";
import { ResizeHandle } from "./resize-handle";
import { SessionSidebar } from "./session-sidebar";
import { SettingsModal } from "./settings-modal";
import { ToastHost } from "./toast-host";
import { useStage } from "./use-stage";
import { WorkspacePanel, type WorkspaceTabId } from "./workspace-panel";

export interface AppProps {
  autoBootstrap?: boolean;
}

/** 窗口尺寸变化时触发重渲染，以便按可用宽度重新夹取工作区宽度。 */
function useViewportWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 0 : window.innerWidth));
  useEffect(() => {
    const handleResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return width;
}

export function App({ autoBootstrap = true }: AppProps) {
  const bootstrap = useSessionStore((s) => s.bootstrap);
  const dispose = useSessionStore((s) => s.dispose);
  const respondUi = useSessionStore((s) => s.respondUi);
  const authRequired = useSessionStore((s) => s.authRequired);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const draftSessionId = useSessionStore((s) => s.draftSessionId);
  const activeSessionArchived = useSessionStore(
    (s) => Boolean(s.sessions.find((item) => item.id === s.activeSessionId)?.archived),
  );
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

  const stage = useStage();
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>("map");
  const [attachments, setAttachments] = useState<Array<{ assetId: string }>>([]);

  // 订阅系统深浅色切换
  useEffect(() => subscribeSystemTheme(), []);

  // 订阅窗口宽度：变化时重新计算工作区可用宽度，避免对话栏被挤压
  useViewportWidth();
  const fittedWorkspaceWidth = fitWorkspaceWidth(workspaceWidth, sidebarWidth, sidebarCollapsed);

  const prevSelectionRef = useRef({ activeProjectId, activeSessionId });
  useEffect(() => {
    const prev = prevSelectionRef.current;
    prevSelectionRef.current = { activeProjectId, activeSessionId };
    if (prev.activeProjectId === activeProjectId && prev.activeSessionId === activeSessionId) return;
    // 草稿态 (null) 首次发送落盘为真实会话时保留引用，待发送成功后再清理
    if (
      prev.activeProjectId === activeProjectId &&
      prev.activeSessionId === null &&
      activeSessionId !== null &&
      activeSessionId === draftSessionId
    ) {
      return;
    }
    setAttachments([]);
  }, [activeProjectId, activeSessionId, draftSessionId]);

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
    if (activeSessionArchived) {
      useUiRequestStore.getState().pushNotification("当前对话已归档，请先取消归档", "info");
      return;
    }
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
      <div className="relative flex h-full w-full items-center justify-center overflow-hidden p-6 text-foreground">
        <OceanBackdrop stage="welcome" />
        <GlassPanel
          strength="strong"
          className="relative z-10 flex w-full max-w-sm flex-col items-center gap-8 rounded-4xl p-10 text-center"
        >
          <div className="flex flex-col items-center gap-4">
            <KeyRound className="text-primary" />
            <h1 className="text-lg font-semibold text-foreground">需要访问口令</h1>
          </div>
          <Button className="w-full" onClick={() => void bootstrap()}>
            重新验证
          </Button>
        </GlassPanel>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden text-foreground">
      <OceanBackdrop stage={stage} />

      <div
        className={stage === "welcome"
          ? "pointer-events-none relative z-10 flex h-full w-full"
          : "relative z-10 flex h-full w-full overflow-hidden p-3"}
      >
        {stage === "workspace" && !sidebarCollapsed && (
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
          stage={stage}
          attachments={attachments.map((attachment) => attachment.assetId)}
          onRemoveAttachment={handleRemoveAttachment}
          onAttachmentsSent={handleAttachmentsSent}
          onOpenAsset={handleOpenAsset}
          onReferenceAsset={handleInsertAssetRef}
        />

        {stage === "workspace" && !workspaceCollapsed && (
          <ResizeHandle
            direction="left"
            label="调节右侧工作面板宽度"
            currentWidth={fittedWorkspaceWidth}
            onResize={setWorkspaceWidth}
            onReset={resetWorkspaceWidth}
          />
        )}

        {stage === "workspace" && (
          <WorkspacePanel
            width={fittedWorkspaceWidth}
            collapsed={workspaceCollapsed}
            onCollapsedChange={setWorkspaceCollapsed}
            activeTab={activeTab}
            onTabChange={setActiveTab}
            onInsertAssetRef={handleInsertAssetRef}
          />
        )}
      </div>

      <SettingsModal />
      <UiRequestModal onRespond={respondUi} />
      <ToastHost />
    </div>
  );
}

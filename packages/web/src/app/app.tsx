import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { OceanBackdrop } from "@/backdrop/ocean-backdrop";
import { KeyRound } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { UiRequestModal } from "@/dialogs/ui-request-modal";
import { subscribeSystemTheme } from "@/stores/appearance-store";
import { useChatStore } from "@/stores/chat-store";
import { drawerLayout, fitWorkspaceWidth, useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { SideDrawer } from "./welcome-stage";
import { ChatPane } from "./chat-pane";
import { ResizeHandle } from "./resize-handle";
import { SessionSidebar } from "./session-sidebar";
import { SettingsModal } from "./settings-modal";
import { ToastHost } from "./toast-host";
import { WorkspacePanel, type WorkspaceTabId } from "./workspace-panel";

export interface AppProps { autoBootstrap?: boolean; }
export type Stage = "welcome" | "workspace";

function reflow(change: () => void) {
  if (!document.startViewTransition || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return change();
  document.startViewTransition(() => flushSync(change));
}

export function App({ autoBootstrap = true }: AppProps) {
  const bootstrap = useSessionStore((s) => s.bootstrap);
  const dispose = useSessionStore((s) => s.dispose);
  const respondUi = useSessionStore((s) => s.respondUi);
  const authRequired = useSessionStore((s) => s.authRequired);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const hasItems = useChatStore((s) => s.items.length > 0);
  const windowTitle = useUiRequestStore((s) => s.windowTitle);

  const sidebarWidth = useLayoutStore((s) => s.sidebarWidth);
  const sidebarCollapsed = useLayoutStore((s) => s.sidebarCollapsed);
  const setSidebarWidth = useLayoutStore((s) => s.setSidebarWidth);
  const resetSidebarWidth = useLayoutStore((s) => s.resetSidebarWidth);
  const workspaceWidth = useLayoutStore((s) => s.workspaceWidth);
  const workspaceCollapsed = useLayoutStore((s) => s.workspaceCollapsed);
  const setWorkspaceWidth = useLayoutStore((s) => s.setWorkspaceWidth);
  const resetWorkspaceWidth = useLayoutStore((s) => s.resetWorkspaceWidth);
  const setWorkspaceCollapsed = useLayoutStore((s) => s.setWorkspaceCollapsed);

  const stage: Stage = activeSessionId || hasItems ? "workspace" : "welcome";
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>("map");
  const [vw, setVw] = useState(() => (typeof window === "undefined" ? 0 : window.innerWidth));

  useEffect(() => subscribeSystemTheme(), []);
  useEffect(() => {
    const onResize = () => setVw(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    if (!autoBootstrap) return;
    void bootstrap();
    return () => dispose();
  }, [autoBootstrap, bootstrap, dispose]);
  useEffect(() => { if (windowTitle) document.title = windowTitle; }, [windowTitle]);

  const [drawer, setDrawer] = useState<"left" | "right" | null>(null);
  const { left, right } = drawerLayout(vw, sidebarWidth);
  const hideSidebar = left || sidebarCollapsed;
  const hideWorkspace = right || workspaceCollapsed;
  const fittedWidth = fitWorkspaceWidth(workspaceWidth, sidebarWidth, hideSidebar);
  const closeDrawer = () => setDrawer(null);
  useEffect(() => { setDrawer(null); }, [stage, left, right]);
  useEffect(() => useWorkspaceStore.subscribe((next, prev) => {
    if (stage !== "workspace") return;
    if (next.mapRequest !== prev.mapRequest) {
      setActiveTab("map");
      if (right) setDrawer("right");
      else setWorkspaceCollapsed(false);
    } else if (next.fileReference && next.fileReference !== prev.fileReference) setDrawer(null);
  }), [right, stage, setWorkspaceCollapsed]);

  const workspace = <WorkspacePanel width={right ? "100%" : fittedWidth} activeTab={activeTab} onTabChange={setActiveTab}
    onClose={() => right ? closeDrawer() : reflow(() => setWorkspaceCollapsed(true))} />;

  if (authRequired) {
    return (
      <div className="relative flex h-full w-full items-center justify-center overflow-hidden p-6 text-foreground">
        <OceanBackdrop stage="welcome" />
        <GlassPanel strength="strong" className="relative z-10 flex w-full max-w-sm flex-col items-center gap-8 rounded-4xl p-10 text-center">
          <div className="flex flex-col items-center gap-4">
            <KeyRound className="text-primary" />
            <h1 className="text-lg font-semibold text-foreground">需要访问口令</h1>
          </div>
          <Button className="w-full" onClick={() => void bootstrap()}>重新验证</Button>
        </GlassPanel>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden text-foreground">
      <OceanBackdrop stage={stage} />
      <div className={stage === "welcome" ? "pointer-events-none relative z-10 flex h-full w-full" : "relative z-10 flex h-full w-full overflow-hidden p-3"}>
        {stage === "workspace" && !hideSidebar && (
          <>
            <SessionSidebar width={sidebarWidth} onClose={() => reflow(() => useLayoutStore.getState().toggleSidebar())} />
            <ResizeHandle direction="right" label="调节左侧对话栏宽度" currentWidth={sidebarWidth} onResize={setSidebarWidth} onReset={resetSidebarWidth} />
          </>
        )}
        <ChatPane stage={stage}
          openSidebar={hideSidebar ? () => left ? setDrawer("left") : reflow(() => useLayoutStore.getState().toggleSidebar()) : undefined}
          openWorkspace={hideWorkspace ? () => right ? setDrawer("right") : reflow(() => setWorkspaceCollapsed(false)) : undefined} />
        {stage === "workspace" && !hideWorkspace && (
          <ResizeHandle direction="left" label="调节右侧工作面板宽度" currentWidth={fittedWidth} onResize={setWorkspaceWidth} onReset={resetWorkspaceWidth} />
        )}
        {stage === "workspace" && !hideWorkspace && workspace}
        {stage === "workspace" && left && <SideDrawer open={drawer === "left"} onClose={closeDrawer} />}
        {stage === "workspace" && right && <SideDrawer open={drawer === "right"} onClose={closeDrawer}>{workspace}</SideDrawer>}
      </div>
      <SettingsModal />
      <UiRequestModal onRespond={respondUi} />
      <ToastHost />
    </div>
  );
}

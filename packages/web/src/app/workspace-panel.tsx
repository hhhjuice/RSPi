import { lazy, Suspense, useEffect } from "react";
import { Loader2, PanelRightClose } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { GlassPanel } from "@/components/ui/glass-panel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AssetPanel } from "@/panels/asset-panel";
import { FilePanel } from "@/panels/file-panel";
import { PlanPanel } from "@/panels/plan-panel";
import { DEFAULT_WORKSPACE_WIDTH } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const MapPanel = lazy(() => import("@/map/map-panel").then((m) => ({ default: m.MapPanel })));
const ReportPanel = lazy(() =>
  import("@/panels/report-panel").then((m) => ({ default: m.ReportPanel })),
);

const tabs = [
  ["map", "地图"],
  ["plan", "计划"],
  ["assets", "资产"],
  ["files", "文件"],
  ["report", "报告"],
] as const;

export type WorkspaceTabId = (typeof tabs)[number][0];

export interface WorkspacePanelProps {
  width?: number;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  activeTab: WorkspaceTabId;
  onTabChange: (tab: WorkspaceTabId) => void;
  onInsertAssetRef?: (assetId: string) => void;
}

export function WorkspacePanel({
  width = DEFAULT_WORKSPACE_WIDTH,
  collapsed = false,
  onCollapsedChange,
  activeTab,
  onTabChange,
  onInsertAssetRef,
}: WorkspacePanelProps) {
  const projectId = useSessionStore((s) => s.activeProjectId);

  useEffect(
    () =>
      useWorkspaceStore.subscribe((next, prev) => {
        if (next.mapRequest !== prev.mapRequest) {
          onCollapsedChange?.(false);
          onTabChange("map");
        }
      }),
    [onTabChange, onCollapsedChange],
  );

  if (collapsed) return null;

  return (
    <GlassPanel
      as="aside"
      style={{ width }}
      className="animate-panel-rise isolate flex h-full shrink-0 flex-col overflow-hidden rounded-3xl"
    >
      <Tabs
        value={activeTab}
        onValueChange={(value) => onTabChange(value as WorkspaceTabId)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="group flex h-16 shrink-0 items-center justify-between gap-2 px-4">
          <TabsList className="min-w-0 flex-1 overflow-x-auto">
            {tabs.map(([id, label]) => (
              <TabsTrigger key={id} value={id} className="whitespace-nowrap px-2">
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          {onCollapsedChange && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="reveal shrink-0"
              aria-label="收起工作面板"
              title="收起工作面板"
              onClick={() => onCollapsedChange(true)}
            >
              <PanelRightClose />
            </Button>
          )}
        </div>

        <TabsContent
          key={projectId ?? "none"}
          value={activeTab}
          className={
            activeTab === "map"
              ? "relative overflow-hidden bg-surface-solid"
              : activeTab === "report"
                ? "bg-surface-solid"
                : undefined
          }
        >
          {!projectId ? (
            <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
              选择一个项目
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center p-6 text-muted-foreground">
                  <Loader2 className="animate-spin" aria-label="加载中" />
                </div>
              }
            >
              {activeTab === "map" && <MapPanel projectId={projectId} />}
              {activeTab === "plan" && <PlanPanel projectId={projectId} />}
              {activeTab === "assets" && (
                <AssetPanel
                  projectId={projectId}
                  onReference={onInsertAssetRef}
                  onMap={() => onTabChange("map")}
                />
              )}
              {activeTab === "files" && (
                <FilePanel projectId={projectId} onOpenMap={() => onTabChange("map")} />
              )}
              {activeTab === "report" && <ReportPanel projectId={projectId} />}
            </Suspense>
          )}
        </TabsContent>
      </Tabs>
    </GlassPanel>
  );
}

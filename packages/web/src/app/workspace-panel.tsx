import {
  ClipboardList,
  Database,
  FileText,
  FolderTree,
  Map as MapIcon,
  PanelRightClose,
} from "lucide-react";
import { lazy, Suspense, useEffect } from "react";
import { Button } from "@/components/ui/button";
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
  ["map", "地图", MapIcon],
  ["plan", "计划", ClipboardList],
  ["assets", "资产", Database],
  ["files", "文件", FolderTree],
  ["report", "报告", FileText],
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
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col bg-background"
    >
      <Tabs
        value={activeTab}
        onValueChange={(value) => onTabChange(value as WorkspaceTabId)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface/80 px-3">
          <TabsList className="grid min-w-0 flex-1 grid-cols-5">
            {tabs.map(([id, label, Icon]) => (
              <TabsTrigger key={id} value={id} className="px-1.5 py-1 whitespace-nowrap">
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{label}</span>
              </TabsTrigger>
            ))}
          </TabsList>

          {onCollapsedChange && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7.5 w-7.5 shrink-0"
              aria-label="收起工作面板"
              title="收起工作面板"
              onClick={() => onCollapsedChange(true)}
            >
              <PanelRightClose className="h-4 w-4" />
            </Button>
          )}
        </div>

        <TabsContent
          key={projectId ?? "none"}
          value={activeTab}
          className={activeTab === "map" ? "overflow-hidden" : "bg-background"}
        >
          {!projectId ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
              请先在左侧选择或添加一个工作区项目
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
                  正在加载…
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
    </aside>
  );
}

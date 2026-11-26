import {
  ClipboardList,
  Database,
  FileText,
  FolderTree,
  Map as MapIcon,
  PanelRightClose,
  PanelRightOpen,
  Settings,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAssetStore } from "@/stores/asset-store";
import { useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";

export type WorkspaceTabId = "map" | "plan" | "assets" | "files" | "report" | "settings";

export interface WorkspacePanelProps {
  activeTab: WorkspaceTabId;
  onTabChange: (tab: WorkspaceTabId) => void;
  onInsertAssetRef?: (assetId: string) => void;
}

export function WorkspacePanel({
  activeTab,
  onTabChange,
  onInsertAssetRef,
}: WorkspacePanelProps) {
  const [collapsed, setCollapsed] = useState(false);

  const layers = useMapStore((s) => s.layers);
  const basemap = useMapStore((s) => s.basemap);
  const tasks = usePlanStore((s) => s.tasks);
  const activeTaskId = usePlanStore((s) => s.activeTaskId);
  const plansByTaskId = usePlanStore((s) => s.plansByTaskId);
  const reportsByTaskId = usePlanStore((s) => s.reportsByTaskId);
  const assets = useAssetStore((s) => s.assets);

  const activePlan = activeTaskId ? plansByTaskId[activeTaskId] : null;
  const reports = Object.entries(reportsByTaskId);

  if (collapsed) {
    return (
      <aside className="flex h-full w-10 shrink-0 flex-col items-center border-l border-border bg-surface py-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label="展开工作面板"
          onClick={() => setCollapsed(false)}
        >
          <PanelRightOpen className="h-4 w-4" />
        </Button>
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-96 shrink-0 flex-col border-l border-border bg-surface">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
        <span className="text-xs font-semibold text-foreground">工作面板</span>
        <Button
          variant="ghost"
          size="icon"
          aria-label="收起工作面板"
          onClick={() => setCollapsed(true)}
        >
          <PanelRightClose className="h-4 w-4" />
        </Button>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(value) => onTabChange(value as WorkspaceTabId)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList className="overflow-x-auto">
          <TabsTrigger value="map">
            <MapIcon className="h-3.5 w-3.5" />
            地图
          </TabsTrigger>
          <TabsTrigger value="plan">
            <ClipboardList className="h-3.5 w-3.5" />
            计划
            {tasks.length > 0 && (
              <span className="ml-0.5 font-mono text-[10px] opacity-75">{tasks.length}</span>
            )}
          </TabsTrigger>
          <TabsTrigger value="assets">
            <Database className="h-3.5 w-3.5" />
            资产
            {assets.length > 0 && (
              <span className="ml-0.5 font-mono text-[10px] opacity-75">{assets.length}</span>
            )}
          </TabsTrigger>
          <TabsTrigger value="files">
            <FolderTree className="h-3.5 w-3.5" />
            文件
          </TabsTrigger>
          <TabsTrigger value="report">
            <FileText className="h-3.5 w-3.5" />
            报告
          </TabsTrigger>
          <TabsTrigger value="settings">
            <Settings className="h-3.5 w-3.5" />
            设置
          </TabsTrigger>
        </TabsList>

        <TabsContent value="map" className="p-4">
          <div className="space-y-3 rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">遥感影像与矢量画布</span>
              <Badge variant="secondary">底图：{basemap}</Badge>
            </div>
            <p className="text-muted-foreground">
              OpenLayers 地图与 proj4 投影注册将在阶段 3 挂载。当前 `mapStore` 已就绪（已登记图层 {layers.length} 个）。
            </p>
          </div>
        </TabsContent>

        <TabsContent value="plan" className="p-4 space-y-3">
          {activePlan ? (
            <div className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">{activePlan.goal}</span>
                <Badge variant="outline">{activePlan.status}</Badge>
              </div>
              <ol className="space-y-1.5">
                {activePlan.steps.map((step) => (
                  <li
                    key={step.id}
                    className="flex items-center justify-between rounded border border-border bg-surface-subtle px-2.5 py-1.5"
                  >
                    <span className="truncate font-medium">{step.title}</span>
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      {step.status}
                    </Badge>
                  </li>
                ))}
              </ol>
            </div>
          ) : tasks.length > 0 ? (
            <ul className="space-y-1.5 text-xs">
              {tasks.map((task) => (
                <li
                  key={task.taskId}
                  className="flex items-center justify-between rounded border border-border bg-surface-subtle px-2.5 py-2"
                >
                  <span className="truncate">{task.goal}</span>
                  <Badge variant="outline">{task.status}</Badge>
                </li>
              ))}
            </ul>
          ) : (
            <div className="rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs text-muted-foreground">
              当前暂无活动任务计划；当 Agent 推送 `rspi-plan` 条目时将实时同步到此处。
            </div>
          )}
        </TabsContent>

        <TabsContent value="assets" className="p-4 space-y-2">
          {assets.length > 0 ? (
            <ul className="space-y-1.5 text-xs">
              {assets.map((asset) => (
                <li
                  key={asset.assetId}
                  className="flex items-center justify-between gap-2 rounded border border-border bg-surface-subtle px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-primary">{asset.assetId}</span>
                      <Badge variant="secondary" className="text-[10px]">
                        {asset.kind}
                      </Badge>
                    </div>
                    {asset.localPath && (
                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                        {asset.localPath}
                      </div>
                    )}
                  </div>
                  {onInsertAssetRef && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => onInsertAssetRef(asset.assetId)}
                    >
                      引用
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <div className="rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs text-muted-foreground">
              当前项目尚未登记地理资产；勘查或产物下载后将通过 `rspi-asset` 自动同步。
            </div>
          )}
        </TabsContent>

        <TabsContent value="files" className="p-4">
          <div className="rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs text-muted-foreground">
            工作区文件树与拖拽上传面板将在阶段 3 接入 `/api/projects/:pid/tree` 与 `/uploads`。
          </div>
        </TabsContent>

        <TabsContent value="report" className="p-4 space-y-2">
          {reports.length > 0 ? (
            reports.map(([taskId, report]) => (
              <div
                key={taskId}
                className="rounded-md border border-border bg-surface-subtle p-3 text-xs space-y-1"
              >
                <div className="font-mono text-[11px] font-semibold text-primary">
                  {report.path}
                </div>
                <p className="text-muted-foreground">{report.summary}</p>
              </div>
            ))
          ) : (
            <div className="rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs text-muted-foreground">
              暂无交付报告；任务结束推送 `rspi-report` 后将展示报告摘要与下载入口。
            </div>
          )}
        </TabsContent>

        <TabsContent value="settings" className="p-4">
          <div className="rounded-lg border border-dashed border-border bg-surface-subtle p-4 text-xs text-muted-foreground">
            模型切换、MCP 服务启停、审批规则与项目记忆编辑将在阶段 3 接入 `/api/settings/*`。
          </div>
        </TabsContent>
      </Tabs>
    </aside>
  );
}

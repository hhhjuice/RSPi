import { ClipboardList, Database, FileText, FolderTree, Map as MapIcon, PanelRightClose, PanelRightOpen, Settings } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AssetPanel } from "@/panels/asset-panel";
import { FilePanel } from "@/panels/file-panel";
import { PlanPanel } from "@/panels/plan-panel";
import { SettingsPanel } from "@/panels/settings-panel";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

const MapPanel = lazy(() => import("@/map/map-panel").then(m => ({ default: m.MapPanel })));
const ReportPanel = lazy(() => import("@/panels/report-panel").then(m => ({ default: m.ReportPanel })));

const tabs = [
  ["map", "地图", MapIcon], ["plan", "计划", ClipboardList], ["assets", "资产", Database],
  ["files", "文件", FolderTree], ["report", "报告", FileText], ["settings", "设置", Settings],
] as const;

export type WorkspaceTabId = typeof tabs[number][0];
export interface WorkspacePanelProps {
  activeTab: WorkspaceTabId;
  onTabChange: (tab: WorkspaceTabId) => void;
  onInsertAssetRef?: (assetId: string) => void;
}

export function WorkspacePanel({ activeTab, onTabChange, onInsertAssetRef }: WorkspacePanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const projectId = useSessionStore(s => s.activeProjectId);
  useEffect(() => useWorkspaceStore.subscribe((next, prev) => {
    if (next.mapRequest !== prev.mapRequest) { setCollapsed(false); onTabChange("map"); }
  }), [onTabChange]);

  if (collapsed) return <aside className="flex h-full w-10 shrink-0 justify-center border-l bg-surface py-2">
    <Button variant="ghost" size="icon" aria-label="展开工作面板" onClick={() => setCollapsed(false)}><PanelRightOpen size={16} /></Button></aside>;
  return <aside className="workspace-pane flex h-full shrink-0 flex-col border-l bg-surface">
    <div className="flex h-11 shrink-0 items-center justify-between border-b px-3">
      <span className="text-xs font-semibold">工作面板</span>
      <Button variant="ghost" size="icon" aria-label="收起工作面板" onClick={() => setCollapsed(true)}><PanelRightClose size={16} /></Button>
    </div>
    <Tabs value={activeTab} onValueChange={value => onTabChange(value as WorkspaceTabId)} className="flex min-h-0 flex-1 flex-col">
      <TabsList className="grid h-auto grid-cols-6 px-1">
        {tabs.map(([id, label, Icon]) => <TabsTrigger key={id} value={id} className="justify-center px-0.5 py-2 whitespace-nowrap"><Icon className="h-3.5 w-3.5" />{label}</TabsTrigger>)}
      </TabsList>
      <TabsContent key={projectId} value={activeTab}>
        {!projectId ? <p className="panel-body panel-hint">请先选择项目</p> : <Suspense fallback={<p className="panel-body panel-hint">正在加载…</p>}>
          {activeTab === "map" && <div className="p-3"><MapPanel projectId={projectId} /></div>}
          {activeTab === "plan" && <PlanPanel projectId={projectId} />}
          {activeTab === "assets" && <AssetPanel projectId={projectId} onReference={onInsertAssetRef} onMap={() => onTabChange("map")} />}
          {activeTab === "files" && <FilePanel projectId={projectId} />}
          {activeTab === "report" && <ReportPanel projectId={projectId} />}
          {activeTab === "settings" && <SettingsPanel projectId={projectId} />}
        </Suspense>}
      </TabsContent>
    </Tabs>
  </aside>;
}

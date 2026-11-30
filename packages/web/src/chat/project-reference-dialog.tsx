import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AssetPanel } from "@/panels/asset-panel";
import { ProjectDirectory } from "@/panels/file-panel";
import { useWorkspaceStore } from "@/stores/workspace-store";

export function ProjectReferenceDialog({
  projectId,
  open,
  onOpenChange,
  onReferenceAsset,
  onCloseAutoFocus,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReferenceAsset: (assetId: string) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col overflow-hidden" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle className="pr-12">引用项目内容</DialogTitle>
        <DialogDescription>选择要引用的资产或项目文件</DialogDescription>
        <Tabs defaultValue="assets" className="flex min-h-0 flex-col gap-4">
          <TabsList aria-label="引用类型" className="self-start">
            <TabsTrigger value="assets">资产</TabsTrigger>
            <TabsTrigger value="files">文件</TabsTrigger>
          </TabsList>
          <TabsContent value="assets" className="min-h-0 overflow-y-auto">
            <AssetPanel
              projectId={projectId}
              onReference={(assetId) => {
                onReferenceAsset(assetId);
                onOpenChange(false);
              }}
            />
          </TabsContent>
          <TabsContent value="files" className="min-h-0 overflow-y-auto">
            <ProjectDirectory
              projectId={projectId}
              path="."
              onReference={(path) => {
                useWorkspaceStore.getState().insertFile(path);
                onOpenChange(false);
              }}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

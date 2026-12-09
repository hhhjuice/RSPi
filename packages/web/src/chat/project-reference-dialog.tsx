import { lazy, Suspense } from "react";
import { Loader2 } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceStore } from "@/stores/workspace-store";

const ProjectDirectory = lazy(() => import("@/panels/file-panel").then((m) => ({ default: m.ProjectDirectory })));

export function ProjectReferenceDialog({ projectId, open, onOpenChange, onCloseAutoFocus }: {
  projectId: string; open: boolean; onOpenChange: (open: boolean) => void; onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col overflow-hidden" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle className="pr-12">引用项目文件</DialogTitle>
        <DialogDescription>选择要引用的项目文件</DialogDescription>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {open && (
            <Suspense fallback={<div className="flex items-center justify-center p-6 text-muted-foreground"><Loader2 className="animate-spin" /></div>}>
              <ProjectDirectory projectId={projectId} path="." onReference={(path) => { useWorkspaceStore.getState().insertFile(path); onOpenChange(false); }} />
            </Suspense>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

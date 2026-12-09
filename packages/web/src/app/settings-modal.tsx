import { lazy, Suspense } from "react";
import { Loader2 } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";

const SettingsPanel = lazy(() => import("@/panels/settings-panel").then((m) => ({ default: m.SettingsPanel })));

export function SettingsModal() {
  const open = useLayoutStore((s) => s.settingsOpen);
  const closeSettings = useLayoutStore((s) => s.closeSettings);
  const section = useLayoutStore((s) => s.settingsSection);
  const setSection = useLayoutStore((s) => s.setSettingsSection);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) closeSettings(); }}>
      <DialogContent className="h-[min(720px,88vh)] max-h-[88vh] max-w-[880px] gap-0 overflow-hidden rounded-[40px] p-0">
        <DialogTitle className="sr-only">偏好设置</DialogTitle>
        <DialogDescription className="sr-only">配置外观、模型与智能体、连接器与技能、地图底图、安全审批规则与项目记忆</DialogDescription>
        {open && (
          <Suspense fallback={<div className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" aria-label="加载中" /></div>}>
            <SettingsPanel projectId={activeProjectId} section={section} onSectionChange={setSection} />
          </Suspense>
        )}
      </DialogContent>
    </Dialog>
  );
}

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { SettingsPanel } from "@/panels/settings-panel";
import { useLayoutStore } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";

export function SettingsModal() {
  const open = useLayoutStore((s) => s.settingsOpen);
  const closeSettings = useLayoutStore((s) => s.closeSettings);
  const section = useLayoutStore((s) => s.settingsSection);
  const setSection = useLayoutStore((s) => s.setSettingsSection);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeSettings();
      }}
    >
      <DialogContent className="h-[min(720px,88vh)] max-h-[88vh] max-w-[880px] gap-0 overflow-hidden rounded-[40px] p-0">
        <DialogTitle className="sr-only">偏好设置</DialogTitle>
        <DialogDescription className="sr-only">
          配置外观、模型与智能体、连接器与技能、地图底图、安全审批规则与项目记忆
        </DialogDescription>
        <SettingsPanel
          projectId={activeProjectId}
          section={section}
          onSectionChange={setSection}
        />
      </DialogContent>
    </Dialog>
  );
}

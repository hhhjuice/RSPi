import * as DialogPrimitive from "@radix-ui/react-dialog";
import { DEFAULT_SIDEBAR_WIDTH } from "@/stores/layout-store";
import { SessionSidebar } from "./session-sidebar";

export interface SessionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** 欢迎态下从左侧滑出的磨砂项目与历史抽屉（Esc 或点击遮罩关闭）。 */
export function SessionDrawer({ open, onOpenChange }: SessionDrawerProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim animate-fade-in" />
        <DialogPrimitive.Content
          data-glass=""
          style={{ width: Math.max(DEFAULT_SIDEBAR_WIDTH, 288) }}
          className="glass-strong animate-drawer-in fixed bottom-3 left-3 top-3 z-50 flex max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-3xl text-foreground focus:outline-none"
        >
          <DialogPrimitive.Title className="sr-only">项目与历史对话</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            切换项目、新建对话、查看历史会话或打开偏好设置
          </DialogPrimitive.Description>
          <SessionSidebar
            variant="drawer"
            onClose={() => onOpenChange(false)}
            onSessionPicked={() => onOpenChange(false)}
          />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

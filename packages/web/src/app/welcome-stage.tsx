import * as DialogPrimitive from "@radix-ui/react-dialog";
import { type ReactNode, useRef, useState } from "react";
import { Earth, PanelLeftOpen } from "@/components/icons";
import { GlassPanel } from "@/components/ui/glass-panel";
import { cn } from "@/lib/utils";
import { DEFAULT_SIDEBAR_WIDTH } from "@/stores/layout-store";
import { useSessionStore } from "@/stores/session-store";
import { SessionSidebar } from "./session-sidebar";

export function WelcomeHeader() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);
  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeCount = sessions.filter((s) => !s.archived).length;

  return (
    <>
      <header className="flex h-20 shrink-0 items-center px-4 sm:px-6">
        <GlassPanel as="div" className={cn("inline-flex max-w-full items-center rounded-full transition-opacity duration-150",
          drawerOpen ? "pointer-events-none opacity-0" : "pointer-events-auto opacity-100",
          !activeProject && !drawerOpen && "ring-1 ring-primary/50")}>
          <button type="button" aria-label="项目与历史对话" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}
            className="flex h-12 min-w-0 max-w-[320px] items-center gap-3 rounded-full pl-4 pr-4 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer select-none">
            <Earth className="shrink-0 text-primary" />
            <span className="shrink-0 text-base font-semibold tracking-tight">RSPi</span>
            <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border-strong" />
            <span className="min-w-0 truncate text-muted-foreground">{activeProject?.name ?? "选择项目"}</span>
            {activeCount > 0 && <span className="shrink-0 tabular-nums text-muted-foreground">{activeCount}</span>}
            <PanelLeftOpen className="shrink-0 text-muted-foreground" />
          </button>
        </GlassPanel>
      </header>

      <SideDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </>
  );
}

export function SideDrawer({ open, onClose, children }: { open: boolean; onClose: () => void; children?: ReactNode }) {
  const title = children ? "工作面板" : "项目与历史对话";
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim animate-fade-in" />
        <DialogPrimitive.Content aria-describedby={undefined}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (document.activeElement === document.body) opener.current?.focus();
          }}
          style={{ width: children ? 560 : Math.max(DEFAULT_SIDEBAR_WIDTH, 288) }}
          className={cn("animate-drawer-in fixed bottom-3 top-3 z-50 flex max-w-[calc(100vw-24px)] flex-col rounded-3xl text-foreground focus:outline-none",
            children ? "drawer-right right-3" : "glass-strong left-3 overflow-hidden")}>
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {children ?? <SessionSidebar variant="drawer" onClose={onClose} onSessionPicked={onClose} />}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

import { useState } from "react";
import { STARTERS } from "@/chat/starters";
import { Earth, PanelLeftOpen } from "@/components/icons";
import { GlassPanel } from "@/components/ui/glass-panel";
import { cn } from "@/lib/utils";
import { useSessionStore } from "@/stores/session-store";
import { SessionDrawer } from "./session-drawer";

export function WelcomeHeader() {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const sessions = useSessionStore((s) => s.sessions);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeSessionCount = sessions.filter((s) => !s.archived).length;

  return (
    <>
      {/* 左上角项目 / 历史胶囊（抽屉打开时平滑隐去，避免半透明叠加重影） */}
      <header className="flex h-20 shrink-0 items-center px-6">
        <GlassPanel
          as="div"
          className={cn(
            "inline-flex items-center rounded-full transition-opacity duration-150",
            drawerOpen ? "pointer-events-none opacity-0" : "pointer-events-auto opacity-100",
            !activeProject && !drawerOpen && "animate-capsule-pulse ring-1 ring-primary/50",
          )}
        >
          <button
            type="button"
            aria-label="项目与历史对话"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
            className="flex h-12 max-w-[320px] items-center gap-3 rounded-full pl-4 pr-4 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 cursor-pointer select-none"
          >
            <Earth className="shrink-0 text-primary" />
            <span className="shrink-0 text-base font-semibold tracking-tight">RSPi</span>
            <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border-strong" />
            <span className="min-w-0 truncate text-muted-foreground">
              {activeProject?.name ?? "选择项目"}
            </span>
            {activeSessionCount > 0 && (
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {activeSessionCount}
              </span>
            )}
            <PanelLeftOpen className="shrink-0 text-muted-foreground" />
          </button>
        </GlassPanel>
      </header>

      <SessionDrawer open={drawerOpen} onOpenChange={setDrawerOpen} />
    </>
  );
}

export function WelcomeStarters({
  disabled,
  onSelect,
}: {
  disabled: boolean;
  onSelect: (prompt: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-3">
      {STARTERS.map(({ icon: Icon, title, prompt }) => (
        <button
          key={title}
          type="button"
          data-glass=""
          disabled={disabled}
          onClick={() => onSelect(prompt)}
          className="glass starter-pill pointer-events-auto inline-flex h-11 items-center gap-2 rounded-full px-5 text-sm font-medium text-foreground hover:bg-surface-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:pointer-events-none disabled:opacity-40 cursor-pointer"
        >
          <Icon className="text-primary" />
          <span>{title}</span>
        </button>
      ))}
    </div>
  );
}

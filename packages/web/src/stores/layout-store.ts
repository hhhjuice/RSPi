import { create } from "zustand";

export type SettingsSectionId = "appearance" | "model" | "mcp" | "map" | "permissions" | "memory";

export const DEFAULT_SIDEBAR_WIDTH = 256;
export const MIN_SIDEBAR_WIDTH = 216;
export const MAX_SIDEBAR_WIDTH = 360;
export const DEFAULT_WORKSPACE_WIDTH = 480;
export const MIN_WORKSPACE_WIDTH = 320;
export const MIN_CHAT_WIDTH = 400;
const LAYOUT_CHROME_WIDTH = 48;
const STORAGE_KEY = "rspi.web.layout.v1";

interface PersistedLayout { sidebarWidth?: number; sidebarCollapsed?: boolean; workspaceWidth?: number; workspaceCollapsed?: boolean; }
export interface LayoutStoreState {
  sidebarWidth: number; sidebarCollapsed: boolean; workspaceWidth: number; workspaceCollapsed: boolean;
  settingsOpen: boolean; settingsSection: SettingsSectionId;
  setSidebarWidth(width: number): void; resetSidebarWidth(): void; setSidebarCollapsed(collapsed: boolean): void; toggleSidebar(): void;
  setWorkspaceWidth(width: number): void; resetWorkspaceWidth(): void; setWorkspaceCollapsed(collapsed: boolean): void; toggleWorkspace(): void;
  openSettings(section?: SettingsSectionId): void; closeSettings(): void; setSettingsSection(section: SettingsSectionId): void; reset(): void;
}

const clamp = (v: number, min: number, max: number) => (Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : min);

export function maxWorkspaceWidth(sidebarWidth: number, sidebarCollapsed: boolean): number {
  if (typeof window === "undefined") return 960;
  const available = window.innerWidth - ((sidebarCollapsed ? 0 : sidebarWidth) + MIN_CHAT_WIDTH + LAYOUT_CHROME_WIDTH);
  return Math.max(MIN_WORKSPACE_WIDTH, Math.min(Math.floor(window.innerWidth * 0.72), available));
}

export const fitWorkspaceWidth = (w: number, sw: number, sc: boolean) => clamp(w, MIN_WORKSPACE_WIDTH, maxWorkspaceWidth(sw, sc));

function readPersisted(): PersistedLayout {
  try { const raw = typeof window !== "undefined" ? window.localStorage.getItem(STORAGE_KEY) : null; return raw ? (JSON.parse(raw) as PersistedLayout) : {}; }
  catch { return {}; }
}

function savePersisted(s: PersistedLayout) {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        sidebarWidth: s.sidebarWidth, sidebarCollapsed: s.sidebarCollapsed,
        workspaceWidth: s.workspaceWidth, workspaceCollapsed: s.workspaceCollapsed,
      }));
    }
  } catch { /* ignore */ }
}

const saved = readPersisted();
const initSw = clamp(saved.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
const initSc = Boolean(saved.sidebarCollapsed);

export const useLayoutStore = create<LayoutStoreState>((set) => {
  const updatePersisted = (fn: (s: LayoutStoreState) => Partial<LayoutStoreState>) => set((s) => {
    const patch = fn(s);
    savePersisted({ ...s, ...patch });
    return patch;
  });

  return {
    sidebarWidth: initSw, sidebarCollapsed: initSc,
    workspaceWidth: clamp(saved.workspaceWidth ?? DEFAULT_WORKSPACE_WIDTH, MIN_WORKSPACE_WIDTH, Math.max(DEFAULT_WORKSPACE_WIDTH, maxWorkspaceWidth(initSw, initSc))),
    workspaceCollapsed: Boolean(saved.workspaceCollapsed),
    settingsOpen: false, settingsSection: "model",

    setSidebarWidth: (w) => updatePersisted((s) => {
      const sidebarWidth = clamp(w, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
      return { sidebarWidth, workspaceWidth: clamp(s.workspaceWidth, MIN_WORKSPACE_WIDTH, maxWorkspaceWidth(sidebarWidth, s.sidebarCollapsed)) };
    }),
    resetSidebarWidth: () => updatePersisted(() => ({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH })),
    setSidebarCollapsed: (sidebarCollapsed) => updatePersisted(() => ({ sidebarCollapsed })),
    toggleSidebar: () => updatePersisted((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    setWorkspaceWidth: (w) => updatePersisted((s) => ({ workspaceWidth: clamp(w, MIN_WORKSPACE_WIDTH, maxWorkspaceWidth(s.sidebarWidth, s.sidebarCollapsed)) })),
    resetWorkspaceWidth: () => updatePersisted((s) => ({ workspaceWidth: clamp(DEFAULT_WORKSPACE_WIDTH, MIN_WORKSPACE_WIDTH, maxWorkspaceWidth(s.sidebarWidth, s.sidebarCollapsed)) })),
    setWorkspaceCollapsed: (workspaceCollapsed) => updatePersisted(() => ({ workspaceCollapsed })),
    toggleWorkspace: () => updatePersisted((s) => ({ workspaceCollapsed: !s.workspaceCollapsed })),
    openSettings: (section) => set((s) => ({ settingsOpen: true, settingsSection: section ?? s.settingsSection })),
    closeSettings: () => set({ settingsOpen: false }),
    setSettingsSection: (settingsSection) => set({ settingsSection }),
    reset: () => set({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH, sidebarCollapsed: false, workspaceWidth: DEFAULT_WORKSPACE_WIDTH, workspaceCollapsed: false, settingsOpen: false, settingsSection: "model" }),
  };
});

import { create } from "zustand";

export type SettingsSectionId = "appearance" | "model" | "mcp" | "map" | "permissions" | "memory";

export const DEFAULT_SIDEBAR_WIDTH = 256;
export const MIN_SIDEBAR_WIDTH = 216;
export const MAX_SIDEBAR_WIDTH = 360;

export const DEFAULT_WORKSPACE_WIDTH = 480;
export const MIN_WORKSPACE_WIDTH = 320;
export const MIN_CHAT_WIDTH = 400;
/** 窗口外边距（左右各 12px）与两条 12px 水面缝隙占用的宽度。 */
const LAYOUT_CHROME_WIDTH = 48;

const STORAGE_KEY = "rspi.web.layout.v1";

interface PersistedLayout {
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  workspaceWidth?: number;
  workspaceCollapsed?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function maxWorkspaceWidth(sidebarWidth: number, sidebarCollapsed: boolean): number {
  if (typeof window === "undefined") return 960;
  const occupied = (sidebarCollapsed ? 0 : sidebarWidth) + MIN_CHAT_WIDTH + LAYOUT_CHROME_WIDTH;
  const available = window.innerWidth - occupied;
  const cap = Math.floor(window.innerWidth * 0.72);
  return Math.max(MIN_WORKSPACE_WIDTH, Math.min(cap, available));
}

/**
 * 按当前窗口宽度夹取工作区实际渲染宽度（不改写用户偏好）。
 * 窗口缩小时保证对话栏不被挤压到 MIN_CHAT_WIDTH 以下，窗口放大后恢复用户设定的宽度。
 */
export function fitWorkspaceWidth(width: number, sidebarWidth: number, sidebarCollapsed: boolean): number {
  return clamp(width, MIN_WORKSPACE_WIDTH, maxWorkspaceWidth(sidebarWidth, sidebarCollapsed));
}

function readPersisted(): PersistedLayout {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as PersistedLayout;
  } catch {
    return {};
  }
}

function savePersisted(next: PersistedLayout): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略浏览器受限存储环境
  }
}

export interface LayoutStoreState {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  workspaceWidth: number;
  workspaceCollapsed: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSectionId;
  setSidebarWidth(width: number): void;
  resetSidebarWidth(): void;
  setSidebarCollapsed(collapsed: boolean): void;
  toggleSidebar(): void;
  setWorkspaceWidth(width: number): void;
  resetWorkspaceWidth(): void;
  setWorkspaceCollapsed(collapsed: boolean): void;
  toggleWorkspace(): void;
  openSettings(section?: SettingsSectionId): void;
  closeSettings(): void;
  setSettingsSection(section: SettingsSectionId): void;
  reset(): void;
}

function initialValues() {
  const saved = readPersisted();
  const sidebarWidth = clamp(saved.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
  const sidebarCollapsed = Boolean(saved.sidebarCollapsed);
  const workspaceWidth = clamp(
    saved.workspaceWidth ?? DEFAULT_WORKSPACE_WIDTH,
    MIN_WORKSPACE_WIDTH,
    Math.max(DEFAULT_WORKSPACE_WIDTH, maxWorkspaceWidth(sidebarWidth, sidebarCollapsed)),
  );
  const workspaceCollapsed = Boolean(saved.workspaceCollapsed);
  return { sidebarWidth, sidebarCollapsed, workspaceWidth, workspaceCollapsed };
}

function persistState(state: Pick<LayoutStoreState, "sidebarWidth" | "sidebarCollapsed" | "workspaceWidth" | "workspaceCollapsed">) {
  savePersisted({
    sidebarWidth: state.sidebarWidth,
    sidebarCollapsed: state.sidebarCollapsed,
    workspaceWidth: state.workspaceWidth,
    workspaceCollapsed: state.workspaceCollapsed,
  });
}

export const useLayoutStore = create<LayoutStoreState>((set) => ({
  ...initialValues(),
  settingsOpen: false,
  settingsSection: "model",

  setSidebarWidth(width) {
    set((state) => {
      const nextWidth = clamp(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
      const nextWorkspace = clamp(
        state.workspaceWidth,
        MIN_WORKSPACE_WIDTH,
        maxWorkspaceWidth(nextWidth, state.sidebarCollapsed),
      );
      const next = { ...state, sidebarWidth: nextWidth, workspaceWidth: nextWorkspace };
      persistState(next);
      return { sidebarWidth: nextWidth, workspaceWidth: nextWorkspace };
    });
  },

  resetSidebarWidth() {
    set((state) => {
      const next = { ...state, sidebarWidth: DEFAULT_SIDEBAR_WIDTH };
      persistState(next);
      return { sidebarWidth: DEFAULT_SIDEBAR_WIDTH };
    });
  },

  setSidebarCollapsed(collapsed) {
    set((state) => {
      const next = { ...state, sidebarCollapsed: collapsed };
      persistState(next);
      return { sidebarCollapsed: collapsed };
    });
  },

  toggleSidebar() {
    set((state) => {
      const collapsed = !state.sidebarCollapsed;
      const next = { ...state, sidebarCollapsed: collapsed };
      persistState(next);
      return { sidebarCollapsed: collapsed };
    });
  },

  setWorkspaceWidth(width) {
    set((state) => {
      const max = maxWorkspaceWidth(state.sidebarWidth, state.sidebarCollapsed);
      const nextWidth = clamp(width, MIN_WORKSPACE_WIDTH, max);
      const next = { ...state, workspaceWidth: nextWidth };
      persistState(next);
      return { workspaceWidth: nextWidth };
    });
  },

  resetWorkspaceWidth() {
    set((state) => {
      const max = maxWorkspaceWidth(state.sidebarWidth, state.sidebarCollapsed);
      const nextWidth = clamp(DEFAULT_WORKSPACE_WIDTH, MIN_WORKSPACE_WIDTH, max);
      const next = { ...state, workspaceWidth: nextWidth };
      persistState(next);
      return { workspaceWidth: nextWidth };
    });
  },

  setWorkspaceCollapsed(collapsed) {
    set((state) => {
      const next = { ...state, workspaceCollapsed: collapsed };
      persistState(next);
      return { workspaceCollapsed: collapsed };
    });
  },

  toggleWorkspace() {
    set((state) => {
      const collapsed = !state.workspaceCollapsed;
      const next = { ...state, workspaceCollapsed: collapsed };
      persistState(next);
      return { workspaceCollapsed: collapsed };
    });
  },

  openSettings(section) {
    set((state) => ({
      settingsOpen: true,
      settingsSection: section ?? state.settingsSection,
    }));
  },

  closeSettings() {
    set({ settingsOpen: false });
  },

  setSettingsSection(section) {
    set({ settingsSection: section });
  },

  reset() {
    set({
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      sidebarCollapsed: false,
      workspaceWidth: DEFAULT_WORKSPACE_WIDTH,
      workspaceCollapsed: false,
      settingsOpen: false,
      settingsSection: "model",
    });
  },
}));

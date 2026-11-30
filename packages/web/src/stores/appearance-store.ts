import { create } from "zustand";

export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type MotionPref = "full" | "static" | "off";

const STORAGE_KEY = "rspi.web.appearance.v1";

interface PersistedAppearance {
  theme?: ThemePref;
  motion?: MotionPref;
}

function isThemePref(value: unknown): value is ThemePref {
  return value === "system" || value === "light" || value === "dark";
}

function isMotionPref(value: unknown): value is MotionPref {
  return value === "full" || value === "static" || value === "off";
}

function readPersisted(): PersistedAppearance {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      theme: isThemePref(parsed.theme) ? parsed.theme : undefined,
      motion: isMotionPref(parsed.motion) ? parsed.motion : undefined,
    };
  } catch {
    return {};
  }
}

function savePersisted(next: PersistedAppearance): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限存储环境
  }
}

function getSystemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function resolveTheme(pref: ThemePref, systemDark: boolean): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  return systemDark ? "dark" : "light";
}

export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export interface AppearanceState {
  theme: ThemePref;
  motion: MotionPref;
  resolvedTheme: ResolvedTheme;
  /** 质量调节器触发自动降级时置 true，本次会话内有效，不落盘。 */
  autoDegraded: boolean;
  setTheme(theme: ThemePref): void;
  setMotion(motion: MotionPref): void;
  setAutoDegraded(degraded: boolean): void;
  syncSystemTheme(): void;
}

const initialPersisted = readPersisted();
const initialTheme: ThemePref = initialPersisted.theme ?? "system";
const initialMotion: MotionPref = initialPersisted.motion ?? "full";
const initialResolved = resolveTheme(initialTheme, getSystemDark());
applyThemeToDocument(initialResolved);

export const useAppearanceStore = create<AppearanceState>((set, get) => ({
  theme: initialTheme,
  motion: initialMotion,
  resolvedTheme: initialResolved,
  autoDegraded: false,

  setTheme(theme) {
    const resolvedTheme = resolveTheme(theme, getSystemDark());
    applyThemeToDocument(resolvedTheme);
    set({ theme, resolvedTheme });
    savePersisted({ theme, motion: get().motion });
  },

  setMotion(motion) {
    // 用户主动重新选择动态模式时清除本次会话自动降级标记
    set({ motion, autoDegraded: motion === "full" ? false : get().autoDegraded });
    savePersisted({ theme: get().theme, motion });
  },

  setAutoDegraded(autoDegraded) {
    if (get().autoDegraded === autoDegraded) return;
    set({ autoDegraded });
  },

  syncSystemTheme() {
    const { theme } = get();
    const resolvedTheme = resolveTheme(theme, getSystemDark());
    applyThemeToDocument(resolvedTheme);
    if (get().resolvedTheme !== resolvedTheme) {
      set({ resolvedTheme });
    }
  },
}));

/** 订阅系统深浅色切换，返回清理函数。 */
export function subscribeSystemTheme(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  const listener = () => useAppearanceStore.getState().syncSystemTheme();
  useAppearanceStore.getState().syncSystemTheme();
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", listener);
    return () => mql.removeEventListener("change", listener);
  }
  mql.addListener(listener);
  return () => mql.removeListener(listener);
}

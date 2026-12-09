import { create } from "zustand";

export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type MotionPref = "full" | "static" | "off";

const STORAGE_KEY = "rspi.web.appearance.v1";
const getSystemDark = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
const resolveTheme = (pref: ThemePref, dark: boolean): ResolvedTheme => (pref === "system" ? (dark ? "dark" : "light") : pref);

export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function readPersisted(): { theme?: ThemePref; motion?: MotionPref } {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return {};
    const p = JSON.parse(raw) as Record<string, unknown>;
    return {
      theme: p.theme === "system" || p.theme === "light" || p.theme === "dark" ? p.theme : undefined,
      motion: p.motion === "full" || p.motion === "static" || p.motion === "off" ? p.motion : undefined,
    };
  } catch { return {}; }
}

const savePersisted = (next: { theme: ThemePref; motion: MotionPref }) => {
  try { if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
};

export interface AppearanceState {
  theme: ThemePref; motion: MotionPref; resolvedTheme: ResolvedTheme; autoDegraded: boolean;
  setTheme(theme: ThemePref): void; setMotion(motion: MotionPref): void; setAutoDegraded(degraded: boolean): void; syncSystemTheme(): void;
}

const init = readPersisted();
const initTheme: ThemePref = init.theme ?? "system";
const initMotion: MotionPref = init.motion ?? "full";
const initResolved = resolveTheme(initTheme, getSystemDark());
applyThemeToDocument(initResolved);

export const useAppearanceStore = create<AppearanceState>((set, get) => ({
  theme: initTheme, motion: initMotion, resolvedTheme: initResolved, autoDegraded: false,
  setTheme(theme) {
    const resolvedTheme = resolveTheme(theme, getSystemDark());
    applyThemeToDocument(resolvedTheme);
    set({ theme, resolvedTheme });
    savePersisted({ theme, motion: get().motion });
  },
  setMotion(motion) {
    set({ motion, autoDegraded: motion === "full" ? false : get().autoDegraded });
    savePersisted({ theme: get().theme, motion });
  },
  setAutoDegraded(autoDegraded) { if (get().autoDegraded !== autoDegraded) set({ autoDegraded }); },
  syncSystemTheme() {
    const resolvedTheme = resolveTheme(get().theme, getSystemDark());
    applyThemeToDocument(resolvedTheme);
    if (get().resolvedTheme !== resolvedTheme) set({ resolvedTheme });
  },
}));

export function subscribeSystemTheme(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  const listener = () => useAppearanceStore.getState().syncSystemTheme();
  listener();
  if (typeof mql.addEventListener === "function") { mql.addEventListener("change", listener); return () => mql.removeEventListener("change", listener); }
  mql.addListener(listener);
  return () => mql.removeListener(listener);
}

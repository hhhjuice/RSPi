import { create } from "zustand";

export type ThemePref = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type MotionPref = "full" | "static" | "off";

export const ACCENTS = [
  ["ocean", "海蓝"], ["teal", "松青"], ["moss", "苔绿"],
  ["amber", "琥珀"], ["clay", "陶土"], ["graphite", "石墨"],
] as const;
export type Accent = (typeof ACCENTS)[number][0];
interface Preferences { theme: ThemePref; motion: MotionPref; accent: Accent; }

const STORAGE_KEY = "rspi.web.appearance.v1";
const getSystemDark = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
const resolveTheme = (pref: ThemePref, dark: boolean): ResolvedTheme => (pref === "system" ? (dark ? "dark" : "light") : pref);

export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function readPersisted(): Partial<Preferences> {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return {};
    const p = JSON.parse(raw) as Record<string, unknown>;
    return {
      accent: ACCENTS.find(([id]) => id === p.accent)?.[0],
      theme: p.theme === "system" || p.theme === "light" || p.theme === "dark" ? p.theme : undefined,
      motion: p.motion === "full" || p.motion === "static" || p.motion === "off" ? p.motion : undefined,
    };
  } catch { return {}; }
}

const savePersisted = ({ theme, motion, accent }: Preferences) => {
  try { if (typeof window !== "undefined") window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme, motion, accent })); } catch { /* ignore */ }
};

export interface AppearanceState extends Preferences {
  resolvedTheme: ResolvedTheme; autoDegraded: boolean;
  setAccent(accent: Accent): void;
  setTheme(theme: ThemePref): void; setMotion(motion: MotionPref): void; setAutoDegraded(degraded: boolean): void; syncSystemTheme(): void;
}

const init = readPersisted();
const initTheme: ThemePref = init.theme ?? "system";
const initMotion: MotionPref = init.motion ?? "full";
const initAccent = init.accent ?? "ocean";
const initResolved = resolveTheme(initTheme, getSystemDark());
if (typeof document !== "undefined") document.documentElement.dataset.accent = initAccent;
applyThemeToDocument(initResolved);

export const useAppearanceStore = create<AppearanceState>((set, get) => ({
  theme: initTheme, motion: initMotion, accent: initAccent, resolvedTheme: initResolved, autoDegraded: false,
  setAccent(accent) {
    if (typeof document !== "undefined") document.documentElement.dataset.accent = accent;
    set({ accent });
    savePersisted(get());
  },
  setTheme(theme) {
    const resolvedTheme = resolveTheme(theme, getSystemDark());
    applyThemeToDocument(resolvedTheme);
    set({ theme, resolvedTheme });
    savePersisted(get());
  },
  setMotion(motion) {
    set({ motion, autoDegraded: motion === "full" ? false : get().autoDegraded });
    savePersisted(get());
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

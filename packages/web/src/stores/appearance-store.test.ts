import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { subscribeSystemTheme, useAppearanceStore } from "./appearance-store";

describe("appearance-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAppearanceStore.setState({ theme: "system", motion: "full", resolvedTheme: "light", autoDegraded: false });
    document.documentElement.removeAttribute("data-theme");
  });
  afterEach(() => { vi.restoreAllMocks(); });

  test("主题与动态偏好持久化，system 模式跟随 matchMedia 自动更新", () => {
    useAppearanceStore.getState().setTheme("dark");
    useAppearanceStore.getState().setMotion("static");
    expect(useAppearanceStore.getState().resolvedTheme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(JSON.parse(window.localStorage.getItem("rspi.web.appearance.v1") ?? "{}")).toEqual({ theme: "dark", motion: "static" });
    useAppearanceStore.getState().setTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    useAppearanceStore.getState().setTheme("system");
    let matches = true;
    const listeners = new Set<() => void>(), prev = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true, writable: true,
      value: vi.fn((q: string) => ({
        matches: q.includes("dark") ? matches : false, media: q, onchange: null,
        addEventListener: (_: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
        addListener: (cb: () => void) => listeners.add(cb), removeListener: (cb: () => void) => listeners.delete(cb), dispatchEvent: () => true,
      }) as unknown as MediaQueryList),
    });
    try {
      const cleanup = subscribeSystemTheme();
      expect(useAppearanceStore.getState().resolvedTheme).toBe("dark");
      matches = false;
      for (const fn of listeners) fn();
      expect(useAppearanceStore.getState().resolvedTheme).toBe("light");
      expect(document.documentElement.dataset.theme).toBe("light");
      cleanup();
    } finally { Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: prev }); }
  });
});

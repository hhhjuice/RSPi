import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { subscribeSystemTheme, useAppearanceStore } from "./appearance-store";

describe("appearance-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAppearanceStore.setState({
      theme: "system",
      motion: "full",
      resolvedTheme: "light",
      autoDegraded: false,
    });
    document.documentElement.removeAttribute("data-theme");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("主题与动态偏好持久化到 localStorage 并同步写入 data-theme", () => {
    useAppearanceStore.getState().setTheme("dark");
    expect(useAppearanceStore.getState().resolvedTheme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    useAppearanceStore.getState().setMotion("static");
    const saved = JSON.parse(window.localStorage.getItem("rspi.web.appearance.v1") ?? "{}");
    expect(saved).toEqual({ theme: "dark", motion: "static" });

    useAppearanceStore.getState().setTheme("light");
    expect(useAppearanceStore.getState().resolvedTheme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  test("system 模式跟随 matchMedia 变化自动更新主题", () => {
    let matches = true;
    const listeners = new Set<() => void>();
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("dark") ? matches : false,
        media: query,
        onchange: null,
        addEventListener: (_event: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_event: string, cb: () => void) => listeners.delete(cb),
        addListener: (cb: () => void) => listeners.add(cb),
        removeListener: (cb: () => void) => listeners.delete(cb),
        dispatchEvent: () => true,
      }) as unknown as MediaQueryList),
    });

    try {
      const cleanup = subscribeSystemTheme();
      expect(useAppearanceStore.getState().resolvedTheme).toBe("dark");
      expect(document.documentElement.dataset.theme).toBe("dark");

      matches = false;
      for (const fn of listeners) fn();
      expect(useAppearanceStore.getState().resolvedTheme).toBe("light");
      expect(document.documentElement.dataset.theme).toBe("light");

      cleanup();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: prevMatchMedia,
      });
    }
  });
});

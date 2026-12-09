import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

if (typeof window !== "undefined" && typeof window.localStorage?.getItem !== "function") {
  const m = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() { return m.size; },
      clear: () => m.clear(),
      getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
      key: (i: number) => Array.from(m.keys())[i] ?? null,
      removeItem: (k: string) => m.delete(k),
      setItem: (k: string, v: string) => m.set(k, String(v)),
    } satisfies Storage,
  });
}

afterEach(cleanup);

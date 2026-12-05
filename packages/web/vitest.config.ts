import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(rootDir, "src"),
      "@rspi/protocol": resolve(rootDir, "../protocol/src/index.ts"),
    },
  },
  test: {
    name: "web",
    root: rootDir,
    environment: "jsdom",
    environmentOptions: {
      jsdom: {
        url: "http://localhost:5173/",
      },
    },
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: [resolve(rootDir, "src/test-setup.ts")],
  },
});

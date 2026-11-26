import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: [
            "packages/{cli,core,geo,protocol,server}/src/**/*.test.ts",
            "packages/extensions/*/src/**/*.test.ts",
          ],
        },
      },
      {
        resolve: {
          alias: {
            "@": resolve(rootDir, "packages/web/src"),
          },
        },
        test: {
          name: "web",
          environment: "jsdom",
          environmentOptions: {
            jsdom: {
              url: "http://localhost:5173/",
            },
          },
          include: ["packages/web/src/**/*.test.{ts,tsx}"],
          setupFiles: [resolve(rootDir, "packages/web/src/test-setup.ts")],
        },
      },
    ],
  },
});

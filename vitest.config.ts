import { defineConfig } from "vitest/config";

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
      "packages/web/vitest.config.ts",
    ],
  },
});

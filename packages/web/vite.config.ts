import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type UserConfig } from "vite";

const rootDir = dirname(fileURLToPath(import.meta.url));

export function createViteConfig(
  target = process.env.RSPI_WEB_TARGET ?? "http://127.0.0.1:8765",
): UserConfig {
  return {
    root: rootDir,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": resolve(rootDir, "src"),
      },
    },
    server: {
      port: 5173,
      proxy: {
        "/api": {
          target,
          changeOrigin: false,
        },
        "/ws": {
          target,
          ws: true,
          changeOrigin: false,
        },
      },
    },
    build: {
      outDir: resolve(rootDir, "dist"),
      emptyOutDir: true,
    },
  };
}

export default defineConfig(() => createViteConfig());

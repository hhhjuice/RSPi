import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type UserConfig } from "vite";

const rootDir = dirname(fileURLToPath(import.meta.url));
const REICON_ICON_RE = /reicon-react[\\/]icons[\\/]/;
const REICON_FILLED_RE =
  /,\s*F:\s*(`(?:\\.|[^`])*`|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')|\bF:\s*(`(?:\\.|[^`])*`|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')\s*,/g;

/** Strip unused Filled (`F:`) SVG paths from reicon-react icons & mark createIcon pure for tree-shaking. */
export function stripReiconFilledPlugin(): Plugin {
  return {
    name: "rspi-strip-reicon-filled",
    enforce: "pre",
    transform(code, id) {
      if (!REICON_ICON_RE.test(id) || !/\bO:\s*[`"']/.test(code)) return null;
      const next = code
        .replace(REICON_FILLED_RE, "")
        .replace(/\bcreateIcon\(/g, "/*#__PURE__*/ createIcon(");
      return next === code ? null : { code: next, map: null };
    },
  };
}

export function createViteConfig(
  target = process.env.RSPI_WEB_TARGET ?? "http://127.0.0.1:8765",
): UserConfig {
  return {
    root: rootDir,
    plugins: [stripReiconFilledPlugin(), react(), tailwindcss()],
    resolve: { alias: { "@": resolve(rootDir, "src") } },
    server: {
      port: 5173,
      proxy: {
        "/api": { target, changeOrigin: false },
        "/ws": { target, ws: true, changeOrigin: false },
      },
    },
    build: { outDir: resolve(rootDir, "dist"), emptyOutDir: true },
  };
}

export default defineConfig(() => createViteConfig());

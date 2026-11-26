// @vitest-environment node
import { describe, expect, test } from "vitest";
import { createViteConfig } from "../vite.config.js";

describe("createViteConfig", () => {
  test("代理 /api 与 /ws 到本地 Hono 端口并禁用 changeOrigin 以满足后端同源校验", () => {
    const config = createViteConfig("http://127.0.0.1:8765");
    const proxy = config.server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"]).toMatchObject({ target: "http://127.0.0.1:8765", changeOrigin: false });
    expect(proxy["/ws"]).toMatchObject({ target: "http://127.0.0.1:8765", ws: true, changeOrigin: false });
  });

  test("允许通过参数覆盖后端代理目标端口", () => {
    const config = createViteConfig("http://127.0.0.1:9999");
    const proxy = config.server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"].target).toBe("http://127.0.0.1:9999");
    expect(proxy["/ws"].target).toBe("http://127.0.0.1:9999");
  });
});

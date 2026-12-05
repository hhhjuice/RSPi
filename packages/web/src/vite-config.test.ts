// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import { createViteConfig } from "../vite.config.js";

describe("createViteConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("无参调用回退默认本地后端地址，且支持通过 RSPI_WEB_TARGET 覆盖", () => {
    vi.stubEnv("RSPI_WEB_TARGET", undefined);
    const fallbackConfig = createViteConfig();
    const fallbackProxy = fallbackConfig.server?.proxy as Record<string, Record<string, unknown>>;
    expect(fallbackProxy["/api"].target).toBe("http://127.0.0.1:8765");
    expect(fallbackProxy["/ws"].target).toBe("http://127.0.0.1:8765");

    vi.stubEnv("RSPI_WEB_TARGET", "http://127.0.0.1:9001");
    const envConfig = createViteConfig();
    const envProxy = envConfig.server?.proxy as Record<string, Record<string, unknown>>;
    expect(envProxy["/api"].target).toBe("http://127.0.0.1:9001");
    expect(envProxy["/ws"].target).toBe("http://127.0.0.1:9001");

    // 生产实现使用 ??（仅判 nullish），因此空串按现有行为透传为 ""
    vi.stubEnv("RSPI_WEB_TARGET", "");
    const emptyConfig = createViteConfig();
    const emptyProxy = emptyConfig.server?.proxy as Record<string, Record<string, unknown>>;
    expect(emptyProxy["/api"].target).toBe("");
    expect(emptyProxy["/ws"].target).toBe("");
  });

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

// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import { createViteConfig, stripReiconFilledPlugin } from "../vite.config.js";

describe("createViteConfig", () => {
  afterEach(() => vi.unstubAllEnvs());

  test.each([
    [undefined, "http://127.0.0.1:8765"],
    ["http://127.0.0.1:9001", "http://127.0.0.1:9001"],
    ["", ""],
  ])("RSPI_WEB_TARGET=%j 映射到 %j 且禁用 changeOrigin", (envVal, expected) => {
    vi.stubEnv("RSPI_WEB_TARGET", envVal);
    const proxy = createViteConfig().server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"]).toMatchObject({ target: expected, changeOrigin: false });
    expect(proxy["/ws"]).toMatchObject({ target: expected, ws: true, changeOrigin: false });
  });

  test("允许通过参数覆盖后端代理目标端口", () => {
    const proxy = createViteConfig("http://127.0.0.1:9999").server?.proxy as Record<string, Record<string, unknown>>;
    expect(proxy["/api"].target).toBe("http://127.0.0.1:9999");
    expect(proxy["/ws"].target).toBe("http://127.0.0.1:9999");
  });

  test("stripReiconFilledPlugin 剥离未使用 F 变体并标记 createIcon 为 pure", () => {
    const plugin = stripReiconFilledPlugin();
    const transform = plugin.transform as (code: string, id: string) => { code: string } | null;
    const src = "const X = createIcon('X', { O: `<path d='M1'/>`, F: `<path d='M2'/>` });";
    const res = transform(src, "/node_modules/reicon-react/icons/X.js");
    expect(res?.code).toContain("/*#__PURE__*/ createIcon(");
    expect(res?.code).toContain("O: `<path d='M1'/>`");
    expect(res?.code).not.toContain("M2");
    expect(transform(src, "/src/other.ts")).toBeNull();
  });
});

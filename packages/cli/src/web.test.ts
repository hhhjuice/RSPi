import { expect, test } from "vitest";
import { webOptions } from "./web.js";

test("web 命令可指定监听地址、池容量和多个数据目录", () => {
  const options = webOptions(["--host", "0.0.0.0", "--port", "4321", "--no-open",
    "--max-sessions", "3", "--idle-ttl-ms", "900", "--data-root", "satellite", "--data-root", "/data"]);
  expect(options).toMatchObject({
    open: false, host: "0.0.0.0", port: 4321, maxSessions: 3, idleTtlMs: 900,
    dataRoots: ["satellite", "/data"],
  });
  expect(() => webOptions(["--port", "12x"])).toThrow();
  expect(() => webOptions(["--max-sessions", "0"])).toThrow();
});

test("未指定数据目录时使用服务端配置", () => {
  expect(webOptions([]).dataRoots).toBeUndefined();
});

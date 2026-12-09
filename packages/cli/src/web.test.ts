import { expect, test } from "vitest";
import { webOptions } from "./web.js";

test("webOptions parses host, pool size, dataRoots, defaults, and rejects invalid ints", () => {
  expect(webOptions(["--host", "0.0.0.0", "--port", "4321", "--no-open", "--max-sessions", "3", "--idle-ttl-ms", "900", "--data-root", "satellite", "--data-root", "/data"]))
    .toMatchObject({ open: false, host: "0.0.0.0", port: 4321, maxSessions: 3, idleTtlMs: 900, dataRoots: ["satellite", "/data"] });
  expect(webOptions([]).dataRoots).toBeUndefined();
  expect(() => webOptions(["--port", "12x"])).toThrow();
  expect(() => webOptions(["--max-sessions", "0"])).toThrow();
});

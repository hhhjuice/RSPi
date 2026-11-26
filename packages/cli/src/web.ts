import { spawn } from "node:child_process";
import { parseArgs } from "node:util";

function integer(value: string | undefined, flag: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < minimum || n > maximum) {
    throw new Error("无效的 --" + flag);
  }
  return n;
}

export function webOptions(args: string[]) {
  const { values } = parseArgs({ args, options: {
    host: { type: "string" }, port: { type: "string" }, token: { type: "string" },
    "data-root": { type: "string", multiple: true }, "max-sessions": { type: "string" },
    "idle-ttl-ms": { type: "string" }, "no-open": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } });
  return {
    host: values.host, port: integer(values.port, "port", 0, 65535),
    token: values.token ?? process.env.RSPI_WEB_TOKEN, dataRoots: values["data-root"],
    maxSessions: integer(values["max-sessions"], "max-sessions", 1),
    idleTtlMs: integer(values["idle-ttl-ms"], "idle-ttl-ms", 1, 2_147_483_647),
    open: !values["no-open"], help: values.help,
  };
}

export async function runWeb(args: string[], cliPath: string, agentDir: string) {
  const { open, help, ...options } = webOptions(args);
  if (help) {
    console.log([
      "rspi web [--host 127.0.0.1] [--port 8765] [--no-open]",
      "         [--token TOKEN] [--data-root DIR ...] [--max-sessions 4] [--idle-ttl-ms 1800000]",
      "其他监听地址需要 RSPI_WEB_TOKEN 或 --token。浏览器首次可通过 /?token=TOKEN 登录。",
    ].join("\n"));
    return;
  }
  const { startServer } = await import("@rspi/server");
  const { url } = await startServer({ ...options, cliPath, agentDir });
  console.log("RSPi Web " + url);
  if (open) {
    const target = new URL(url);
    if (options.token) target.searchParams.set("token", options.token);
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
    const argv = process.platform === "win32" ? ["url.dll,FileProtocolHandler", target.href] : [target.href];
    const browser = spawn(command, argv, { stdio: "ignore", detached: true });
    browser.on("error", () => console.error("请在浏览器中打开 " + url));
    browser.unref();
  }
}

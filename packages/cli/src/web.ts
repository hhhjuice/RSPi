import { spawn } from "node:child_process";
import { parseArgs } from "node:util";

function intOpt(v: string | undefined, flag: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error("无效的 --" + flag);
  return n;
}

export function webOptions(args: string[]) {
  const { values: v } = parseArgs({ args, options: { host: { type: "string" }, port: { type: "string" }, token: { type: "string" }, "data-root": { type: "string", multiple: true }, "max-sessions": { type: "string" }, "idle-ttl-ms": { type: "string" }, "no-open": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  return { host: v.host, port: intOpt(v.port, "port", 0, 65535), token: v.token ?? process.env.RSPI_WEB_TOKEN, dataRoots: v["data-root"], maxSessions: intOpt(v["max-sessions"], "max-sessions", 1), idleTtlMs: intOpt(v["idle-ttl-ms"], "idle-ttl-ms", 1, 2_147_483_647), open: !v["no-open"], help: v.help };
}

export async function runWeb(args: string[], cliPath: string, agentDir: string) {
  const { open, help, ...options } = webOptions(args);
  if (help) return void console.log("rspi web [--host 127.0.0.1] [--port 8765] [--no-open]\n         [--token TOKEN] [--data-root DIR ...] [--max-sessions 4] [--idle-ttl-ms 1800000]\n其他监听地址需要 RSPI_WEB_TOKEN 或 --token。浏览器首次可通过 /?token=TOKEN 登录。");
  const { url } = await (await import("@rspi/server")).startServer({ ...options, cliPath, agentDir });
  console.log("RSPi Web " + url);
  if (!open) return;
  const target = new URL(url); if (options.token) target.searchParams.set("token", options.token);
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  const b = spawn(cmd, process.platform === "win32" ? ["url.dll,FileProtocolHandler", target.href] : [target.href], { stdio: "ignore", detached: true });
  b.on("error", () => console.error("请在浏览器中打开 " + url)); b.unref();
}

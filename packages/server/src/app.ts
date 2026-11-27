import type { Server } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { loadConfig } from "@rspi/core";
import { getAgentDir } from "@rspi/core/paths";
import { lookupEpsg } from "@rspi/geo/crs";
import { MAX_WS_CLIENT_MESSAGE_BYTES } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { WebSocketServer } from "ws";
import { fileRoutes } from "./files/routes.js";
import { Catalog } from "./routes/catalog.js";
import { ledgerRoutes } from "./routes/ledger.js";
import { projectRoutes } from "./routes/projects.js";
import { settingsRoutes } from "./routes/settings.js";
import { accessPolicy } from "./security.js";
import { SessionPool, type SessionPoolOptions } from "./sessions/pool.js";
import { wsRoutes } from "./ws/gateway.js";

export interface WebOptions extends Partial<SessionPoolOptions> {
  cwd?: string;
  host?: string;
  port?: number;
  token?: string;
  webDist?: string;
}

export function createApp(options: WebOptions = {}, shutdown?: AbortSignal) {
  const host = options.host ?? "127.0.0.1";
  const agentDir = resolve(options.agentDir ?? getAgentDir());
  const cliPath = resolve(options.cliPath ?? fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)));
  const cwd = resolve(options.cwd ?? process.cwd());
  const dataRoots = options.dataRoots === undefined
    ? loadConfig({ workspace: cwd, agentDir }).config.web.dataRoots
    : options.dataRoots.map(path => resolve(cwd, path));
  const app = new Hono();
  app.use("*", accessPolicy(host, options.token ?? process.env.RSPI_WEB_TOKEN));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message.split("Stderr:")[0] }, error.status);
    console.error("RSPi Web 请求失败", error);
    return c.json({ error: "服务器内部错误" }, 500);
  });
  const catalog = new Catalog(agentDir);
  const projectTrusted = (rootPath: string) => catalog.projectTrust(rootPath).trusted;
  const pool = new SessionPool({ ...options, agentDir, cliPath, dataRoots }, projectTrusted);
  const getProject = (id: string) => catalog.project(id);
  app.route("/", wsRoutes(async id => catalog.openSession(await catalog.session(id, false), pool)));
  app.route("/", projectRoutes(catalog, pool));
  app.route("/", settingsRoutes({
    agentDir,
    cliPath,
    cwd,
    resolveProject: async (id) => catalog.withTrust(await catalog.project(id)),
    projectTrusted,
    shutdown,
    notify: (change, projectId) => pool.notifyProjectChange(projectId, change),
    onConfigChanged: (_section, projectId) => pool.reclaimIdleSessions(projectId),
  }));
  app.route("/", fileRoutes(getProject, dataRoots, (id, change) => pool.notifyProjectChange(id, change)));
  app.route("/", ledgerRoutes(getProject, dataRoots, shutdown));
  app.get("/api/crs/:code", c => {
    const code = c.req.param("code");
    const result = lookupEpsg(code);
    if ("definition" in result) return c.json({ crs: `EPSG:${code}`, definition: result.definition });
    if (result.issue === "invalid") throw new HTTPException(400, { message: "无效的 EPSG 编号" });
    if (result.issue === "unsupported") throw new HTTPException(422, { message: `EPSG:${code} ${result.reason}` });
    throw new HTTPException(404, { message: `找不到 EPSG:${code} 的定义` });
  });
  app.all("/api/*", c => c.json({ error: "未知的 API 路径" }, 404));
  app.all("/ws/*", c => c.json({ error: "未知的 WebSocket 路径" }, 404));
  const root = options.webDist ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
  if (existsSync(root)) {
    app.use("*", serveStatic({ root }));
    const index = serveStatic({ root, path: "index.html" });
    app.get("*", (c, next) => c.req.header("accept")?.includes("text/html") ? index(c, next) : next());
  } else {
    app.get("/", c => c.text("请先运行 pnpm build 构建 Web 前端。", 503));
  }
  return { app, pool };
}

export async function startServer(options: WebOptions = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8765;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("端口必须是 0–65535 之间的整数");
  const shutdown = new AbortController();
  const { app, pool } = createApp(options, shutdown.signal);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_CLIENT_MESSAGE_BYTES });
  const server = createAdaptorServer({
    fetch: app.fetch, websocket: { server: sockets }, overrideGlobalObjects: false,
  }) as Server;
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); ready(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法获取监听地址");
  const publicHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const url = "http://" + (publicHost.includes(":") ? "[" + publicHost + "]" : publicHost) + ":" + address.port;
  let closing: Promise<void> | undefined;
  const exit = () => { shutdown.abort(); pool.terminateChildren(); };
  function close(): Promise<void> {
    if (closing) return closing;
    closing = (async () => {
      shutdown.abort();
      const stopped = new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
      for (const socket of sockets.clients) socket.terminate();
      server.closeAllConnections();
      try {
        await Promise.all([pool.shutdown(), stopped]);
      } finally {
        process.off("SIGINT", signal);
        process.off("SIGTERM", signal);
        process.off("exit", exit);
      }
    })();
    return closing;
  }
  const signal = () => { void close().catch(error => { console.error(error); process.exitCode = 1; }); };
  process.once("SIGINT", signal);
  process.once("SIGTERM", signal);
  process.once("exit", exit);
  return { url, port: address.port, close };
}

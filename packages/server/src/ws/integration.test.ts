import { once } from "node:events";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { MAX_WS_CLIENT_MESSAGE_BYTES, type Project, type SessionSummary, type WsClientMessage, type WsServerMessage } from "@rspi/protocol";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startServer } from "../app.js";

const token = "integration-only-token";
const bearer = { Authorization: `Bearer ${token}` };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { while (cleanup.length) await cleanup.pop()!(); }
  finally { vi.unstubAllEnvs(); }
});

async function setup(realPi: boolean) {
  vi.stubEnv("PI_OFFLINE", "1");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-ws-")));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const projectRoot = join(dir, "project");
  await mkdir(projectRoot);
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await copyFile(new URL("../sessions/__fixtures__/approval.ts", import.meta.url), join(agentDir, "extensions", "approval.ts"));
  const cliPath = realPi ? fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")))
    : fileURLToPath(new URL("../sessions/__fixtures__/rpc.mjs", import.meta.url));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, agentDir, cliPath, cwd: projectRoot, bufferSize: 2 });
  cleanup.push(() => server.close());
  const url = new URL(server.url);
  const json = async <T>(method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, url), {
      method, headers: { ...bearer, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    expect(response.ok, `${method} ${path} returned ${response.status}`).toBe(true);
    return await response.json() as T;
  };
  const project = await json<Project>("POST", "/api/projects", { rootPath: projectRoot });
  const session = await json<SessionSummary>("POST", `/api/projects/${project.id}/sessions`, { name: "offline" });
  const path = `/api/sessions/${session.id}`;
  await json("POST", path);
  const wsUrl = new URL(`/ws/sessions/${session.id}`, url);
  wsUrl.protocol = "ws:";
  return { url, wsUrl, project, session, projectRoot, entries: () => json<{ entries: SessionEntry[]; leafId: string | null }>("GET", path + "/entries") };
}

async function connect(url: URL, headers: Record<string, string>) {
  const ws = new WebSocket(url, { headers });
  const frames: WsServerMessage[] = [];
  ws.on("message", data => frames.push(JSON.parse(data.toString())));
  cleanup.push(() => { if (ws.readyState === WebSocket.OPEN) ws.terminate(); });
  await once(ws, "open");
  const send = (message: WsClientMessage) => ws.send(JSON.stringify(message));
  return { ws, frames, send };
}

function custom(frames: WsServerMessage[], type: string) {
  return frames.filter(m => m.type === "event").find(m => m.payload.type === "entry_appended"
    && m.payload.entry.type === "custom" && m.payload.entry.customType === type);
}

it("authenticates the REST and WebSocket transports and replays an offline approval across tabs", async () => {
  const api = await setup(true);
  const projects = new URL("/api/projects", api.url);
  expect((await fetch(projects)).status).toBe(401);
  const denied = new WebSocket(api.wsUrl);
  await expect(once(denied, "open")).rejects.toThrow(/401/);
  const exchange = await fetch(new URL(`/?token=${token}`, api.url), { redirect: "manual" });
  expect(exchange.status).toBe(303);
  expect(exchange.headers.get("location")).not.toContain(token);
  const header = exchange.headers.get("set-cookie")!;
  expect(header).toMatch(/HttpOnly/i);
  expect(header).toMatch(/SameSite=Strict/i);
  const cookie = { Cookie: header.split(";")[0] };
  expect((await fetch(projects, { headers: cookie })).status).toBe(200);
  // 只有临时扩展已加载，才发送扩展命令，整条链路无需模型。
  expect((await api.entries()).entries).toContainEqual(expect.objectContaining({ customType: "fixture-loaded" }));
  const first = await connect(api.wsUrl, bearer);
  const second = await connect(api.wsUrl, cookie);
  await expect.poll(() => custom(first.frames, "fixture-loaded")).toBeDefined();
  const anchor = custom(first.frames, "fixture-loaded")!;
  first.send({ type: "prompt", text: "/fixture-approval" });
  const dialog = (frames: WsServerMessage[]) => frames.filter(m => m.type === "ui_request").find(m => m.request.method === "confirm");
  await expect.poll(() => dialog(first.frames)).toBeDefined();
  await expect.poll(() => dialog(second.frames)).toEqual(dialog(first.frames));
  const id = dialog(first.frames)!.request.id;
  const closed = once(first.ws, "close");
  first.ws.close();
  await closed;
  const reconnect = new URL(api.wsUrl);
  reconnect.searchParams.set("lastSeq", String(anchor.seq));
  const resumed = await connect(reconnect, cookie);
  await expect.poll(() => dialog(resumed.frames)?.request.id).toBe(id);
  second.send({ type: "ui_response", response: { type: "extension_ui_response", id, confirmed: true } });
  for (const client of [resumed, second]) {
    await expect.poll(() => custom(client.frames, "fixture-answered")).toBeDefined();
    expect(client.frames).toContainEqual({ type: "ui_resolved", id });
  }

  for (const value of ["one", "two", "three"]) {
    second.send({ type: "prompt", text: `/fixture-entry ${value}` });
    await expect.poll(() => second.frames).toContainEqual(expect.objectContaining({
      type: "event", payload: { type: "entry_appended", entry: expect.objectContaining({ customType: "fixture-entry", data: { value } }) },
    }));
  }
  if (anchor.payload.type !== "entry_appended") throw new Error("缺少持久条目游标");
  reconnect.searchParams.set("lastEntryId", anchor.payload.entry.id);
  const late = await connect(reconnect, bearer);
  const history = () => late.frames.find(m => m.type === "history");
  await expect.poll(history).toBeDefined();
  expect(history()!.entries.map(e => e.id)).not.toContain(anchor.payload.entry.id);
  expect(history()!.entries).toContainEqual(expect.objectContaining({ customType: "fixture-answered", data: { confirmed: true } }));
  expect(history()!.entries.filter(e => e.type === "custom" && e.customType === "fixture-entry")).toHaveLength(3);
  expect(dialog(late.frames)).toBeUndefined();
}, 15_000);

it("aborts an active run over a second authenticated WebSocket", async () => {
  const { wsUrl } = await setup(false);
  const runner = await connect(wsUrl, bearer);
  const controller = await connect(wsUrl, bearer);
  runner.send({ type: "prompt", text: "hang" });
  await expect.poll(() => controller.frames).toContainEqual({ type: "session_state", state: expect.objectContaining({ status: "running" }) });
  controller.send({ type: "abort" });
  await expect.poll(() => runner.frames).toContainEqual(expect.objectContaining({ type: "event", payload: { type: "agent_settled", aborted: true } }));
  await expect.poll(() => controller.frames.filter(m => m.type === "session_state").at(-1)?.state.status).toBe("idle");
}, 15_000);

function rawHttpGet(baseUrl: URL, rawPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { hostname: baseUrl.hostname, port: baseUrl.port, path: rawPath, method: "GET", headers },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

it("rejects raw HTTP /api/files traversal, cross-site WS Origins, WS ?token= auth, and invalid bearer/cookie", async () => {
  const api = await setup(false);
  await writeFile(join(api.projectRoot, "r.tif"), "raster-bytes");

  // 真实 Node HTTP 请求发送未折叠原始路径，触发 security.ts:41-48
  for (const rawPath of [
    `/api/files/${api.project.id}/inputs/../r.tif`,
    `/api/files/${api.project.id}/%2e%2e/r.tif`,
    `/api/files/${api.project.id}/%ZZ`,
  ]) {
    const res = await rawHttpGet(api.url, rawPath, bearer);
    expect(res.status, rawPath).toBe(400);
  }

  // 错误 Bearer / Cookie 401；//evil.example?token=... 重定向至同源完整 URL（不开放重定向）
  expect((await fetch(new URL("/api/projects", api.url), { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await fetch(new URL("/api/projects", api.url), { headers: { Cookie: "rspi_session=wrong" } })).status).toBe(401);
  const slashSlash = await rawHttpGet(api.url, `//evil.example?token=${token}`, {});
  expect(slashSlash.status).toBe(303);
  expect(slashSlash.headers.location).toBe(`http://127.0.0.1:${api.url.port}//evil.example`);
  expect(new URL(slashSlash.headers.location!).origin).toBe(api.url.origin);
  expect(slashSlash.headers.location).not.toContain(token);

  // 非 Upgrade 访问 WS 路由返回 426
  const nonUpgrade = await fetch(new URL(`/ws/sessions/${api.session.id}`, api.url), { headers: bearer });
  expect(nonUpgrade.status).toBe(426);

  // WS 握手带跨站 Origin / Origin: null / sec-fetch-site: cross-site 返回 403
  for (const headers of [
    { ...bearer, Origin: "https://evil.example" },
    { ...bearer, Origin: "null" },
    { ...bearer, "sec-fetch-site": "cross-site" },
  ]) {
    const ws = new WebSocket(api.wsUrl, { headers });
    await expect(once(ws, "open")).rejects.toThrow(/403/);
  }

  // WS 握手仅带 ?token=（不带 Bearer/Cookie）不得换取 Cookie，返回 401
  const wsWithTokenQuery = new URL(api.wsUrl);
  wsWithTokenQuery.searchParams.set("token", token);
  const deniedTokenQuery = new WebSocket(wsWithTokenQuery);
  await expect(once(deniedTokenQuery, "open")).rejects.toThrow(/401/);
}, 15_000);

it("emits 1001 close code on session reclaim", async () => {
  const api = await setup(false);
  const active = await connect(api.wsUrl, bearer);
  const closedPromise = once(active.ws, "close") as Promise<[number, Buffer]>;
  const archiveRes = await fetch(new URL(`/api/sessions/${api.session.id}`, api.url), {
    method: "PATCH",
    headers: { ...bearer, "Content-Type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  expect(archiveRes.status).toBe(200);
  const [closeCode] = await closedPromise;
  expect(closeCode).toBe(1001);
}, 5_000);

it("closes connection on oversized WS payload", async () => {
  const api = await setup(false);
  const oversizedClient = await connect(api.wsUrl, bearer);
  const oversizedClosed = once(oversizedClient.ws, "close") as Promise<[number, Buffer]>;
  oversizedClient.ws.send(JSON.stringify({ type: "prompt", text: "A".repeat(MAX_WS_CLIENT_MESSAGE_BYTES + 64) }));
  const [oversizeCode] = await oversizedClosed;
  expect([1009, 1011, 1006]).toContain(oversizeCode);
}, 10_000);

import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Project, SessionSummary, WsClientMessage, WsServerMessage } from "@rspi/protocol";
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
  return { url, wsUrl, entries: () => json<{ entries: SessionEntry[]; leafId: string | null }>("GET", path + "/entries") };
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

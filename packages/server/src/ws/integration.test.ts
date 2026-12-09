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

const token = "integration-only-token", bearer = { Authorization: `Bearer ${token}` }, cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { try { while (cleanup.length) await cleanup.pop()!(); } finally { vi.unstubAllEnvs(); } });

async function setup(realPi: boolean) {
  vi.stubEnv("PI_OFFLINE", "1");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-ws-"))), agentDir = join(dir, "agent"), projectRoot = join(dir, "project");
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(projectRoot); await mkdir(join(agentDir, "extensions"), { recursive: true });
  await copyFile(new URL("../sessions/__fixtures__/approval.ts", import.meta.url), join(agentDir, "extensions", "approval.ts"));
  const cliPath = realPi ? fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))) : fileURLToPath(new URL("../sessions/__fixtures__/rpc.mjs", import.meta.url));
  const server = await startServer({ host: "127.0.0.1", port: 0, token, agentDir, cliPath, cwd: projectRoot, bufferSize: 2 });
  cleanup.push(() => server.close());
  const url = new URL(server.url);
  const json = async <T>(method: string, path: string, body?: unknown) => {
    const r = await fetch(new URL(path, url), { method, headers: { ...bearer, "Content-Type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined });
    expect(r.ok, `${method} ${path} -> ${r.status}`).toBe(true);
    return (await r.json()) as T;
  };
  const project = await json<Project>("POST", "/api/projects", { rootPath: projectRoot });
  const session = await json<SessionSummary>("POST", `/api/projects/${project.id}/sessions`, { name: "offline" });
  const path = `/api/sessions/${session.id}`; await json("POST", path);
  const wsUrl = new URL(`/ws/sessions/${session.id}`, url); wsUrl.protocol = "ws:";
  return { url, wsUrl, project, session, projectRoot, entries: () => json<{ entries: SessionEntry[]; leafId: string | null }>("GET", path + "/entries") };
}

async function connect(url: URL, headers: Record<string, string>) {
  const ws = new WebSocket(url, { headers }), frames: WsServerMessage[] = [];
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  cleanup.push(() => { if (ws.readyState === WebSocket.OPEN) ws.terminate(); });
  await once(ws, "open");
  return { ws, frames, send: (m: WsClientMessage) => ws.send(JSON.stringify(m)) };
}

const custom = (frames: WsServerMessage[], type: string) => frames.filter((m) => m.type === "event").find((m) => m.payload.type === "entry_appended" && m.payload.entry.type === "custom" && m.payload.entry.customType === type);
const rawGet = (u: URL, path: string, headers: Record<string, string>) => new Promise<{ status: number; headers: IncomingHttpHeaders }>((res, rej) => {
  const r = httpRequest({ hostname: u.hostname, port: u.port, path, method: "GET", headers }, (m) => { m.resume(); m.on("end", () => res({ status: m.statusCode ?? 0, headers: m.headers })); });
  r.on("error", rej); r.end();
});

it("authenticates REST/WS, replays offline approvals across tabs, and recovers overflow via history", async () => {
  const api = await setup(true), projects = new URL("/api/projects", api.url);
  expect((await fetch(projects)).status).toBe(401);
  await expect(once(new WebSocket(api.wsUrl), "open")).rejects.toThrow(/401/);
  const ex = await fetch(new URL(`/?token=${token}`, api.url), { redirect: "manual" });
  expect(ex.status).toBe(303); expect(ex.headers.get("location")).not.toContain(token);
  const sc = ex.headers.get("set-cookie")!; expect(sc).toMatch(/HttpOnly/i); expect(sc).toMatch(/SameSite=Strict/i);
  const cookie = { Cookie: sc.split(";")[0] };
  expect((await fetch(projects, { headers: cookie })).status).toBe(200);
  expect((await api.entries()).entries).toContainEqual(expect.objectContaining({ customType: "fixture-loaded" }));

  const first = await connect(api.wsUrl, bearer), second = await connect(api.wsUrl, cookie);
  await expect.poll(() => custom(first.frames, "fixture-loaded")).toBeDefined();
  const anchor = custom(first.frames, "fixture-loaded")!;
  first.send({ type: "prompt", text: "/fixture-approval" });
  const dialog = (f: WsServerMessage[]) => f.filter((m) => m.type === "ui_request").find((m) => m.request.method === "confirm");
  await expect.poll(() => dialog(first.frames)).toBeDefined();
  await expect.poll(() => dialog(second.frames)).toEqual(dialog(first.frames));
  const id = dialog(first.frames)!.request.id;
  const closed = once(first.ws, "close"); first.ws.close(); await closed;

  const reconnect = new URL(api.wsUrl); reconnect.searchParams.set("lastSeq", String(anchor.seq));
  const resumed = await connect(reconnect, cookie);
  await expect.poll(() => dialog(resumed.frames)?.request.id).toBe(id);
  second.send({ type: "ui_response", response: { type: "extension_ui_response", id, confirmed: true } });
  for (const c of [resumed, second]) { await expect.poll(() => custom(c.frames, "fixture-answered")).toBeDefined(); expect(c.frames).toContainEqual({ type: "ui_resolved", id }); }

  for (const v of ["one", "two", "three"]) {
    second.send({ type: "prompt", text: `/fixture-entry ${v}` });
    await expect.poll(() => second.frames).toContainEqual(expect.objectContaining({ type: "event", payload: { type: "entry_appended", entry: expect.objectContaining({ customType: "fixture-entry", data: { value: v } }) } }));
  }
  if (anchor.payload.type !== "entry_appended") throw new Error("missing anchor");
  reconnect.searchParams.set("lastEntryId", anchor.payload.entry.id);
  const late = await connect(reconnect, bearer), hist = () => late.frames.find((m) => m.type === "history");
  await expect.poll(hist).toBeDefined();
  expect(hist()!.entries.map((e) => e.id)).not.toContain(anchor.payload.entry.id);
  expect(hist()!.entries).toContainEqual(expect.objectContaining({ customType: "fixture-answered", data: { confirmed: true } }));
  expect(hist()!.entries.filter((e) => e.type === "custom" && e.customType === "fixture-entry")).toHaveLength(3);
  expect(dialog(late.frames)).toBeUndefined();
}, 15_000);

it("aborts run over second WS, enforces raw HTTP/WS security, and emits 1001 / oversize close codes", async () => {
  const api = await setup(false); await writeFile(join(api.projectRoot, "r.tif"), "raster-bytes");
  const runner = await connect(api.wsUrl, bearer), ctrl = await connect(api.wsUrl, bearer);
  runner.send({ type: "prompt", text: "hang" });
  await expect.poll(() => ctrl.frames).toContainEqual({ type: "session_state", state: expect.objectContaining({ status: "running" }) });
  ctrl.send({ type: "abort" });
  await expect.poll(() => runner.frames).toContainEqual(expect.objectContaining({ type: "event", payload: { type: "agent_settled", aborted: true } }));
  await expect.poll(() => ctrl.frames.filter((m) => m.type === "session_state").at(-1)?.state.status).toBe("idle");

  for (const p of [`/api/files/${api.project.id}/inputs/../r.tif`, `/api/files/${api.project.id}/%2e%2e/r.tif`, `/api/files/${api.project.id}/%ZZ`]) expect((await rawGet(api.url, p, bearer)).status, p).toBe(400);
  expect((await fetch(new URL("/api/projects", api.url), { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await fetch(new URL("/api/projects", api.url), { headers: { Cookie: "rspi_session=wrong" } })).status).toBe(401);
  const ss = await rawGet(api.url, `//evil.example?token=${token}`, {});
  expect(ss.status).toBe(303); expect(ss.headers.location).toBe(`http://127.0.0.1:${api.url.port}//evil.example`);
  expect((await fetch(new URL(`/ws/sessions/${api.session.id}`, api.url), { headers: bearer })).status).toBe(426);
  for (const h of [{ ...bearer, Origin: "https://evil.example" }, { ...bearer, Origin: "null" }, { ...bearer, "sec-fetch-site": "cross-site" }]) await expect(once(new WebSocket(api.wsUrl, { headers: h }), "open")).rejects.toThrow(/403/);
  const wsQ = new URL(api.wsUrl); wsQ.searchParams.set("token", token);
  await expect(once(new WebSocket(wsQ), "open")).rejects.toThrow(/401/);

  const big = await connect(api.wsUrl, bearer), bigClose = once(big.ws, "close") as Promise<[number]>;
  big.ws.send(JSON.stringify({ type: "prompt", text: "A".repeat(MAX_WS_CLIENT_MESSAGE_BYTES + 64) }));
  expect([1009, 1011, 1006]).toContain((await bigClose)[0]);

  const reclaimClose = once(runner.ws, "close") as Promise<[number]>;
  expect((await fetch(new URL(`/api/sessions/${api.session.id}`, api.url), { method: "PATCH", headers: { ...bearer, "Content-Type": "application/json" }, body: JSON.stringify({ archived: true }) })).status).toBe(200);
  expect((await reclaimClose)[0]).toBe(1001);
}, 15_000);

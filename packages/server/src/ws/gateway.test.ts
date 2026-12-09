import { once } from "node:events";
import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import type { WsServerMessage } from "@rspi/protocol";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { LiveSession } from "../sessions/live-session.js";
import { parseCommand, parseLastSeq, wsRoutes } from "./gateway.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function startGw(openSession: (id: string) => Promise<LiveSession>) {
  const sockets = new WebSocketServer({ noServer: true });
  const server = createAdaptorServer({ fetch: wsRoutes(openSession).fetch, websocket: { server: sockets }, overrideGlobalObjects: false }) as Server;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => { for (const c of sockets.clients) c.terminate(); server.closeAllConnections(); await new Promise<void>((ok) => server.close(() => ok())); });
  return { wsBase: `ws://127.0.0.1:${port}`, sockets };
}

test("协议命令与重连游标严格校验", () => {
  for (const ok of [
    { type: "prompt", text: "分析", files: ["inputs/scene.tif"], mode: "steer" },
    { type: "set_model", provider: "p", modelId: "m", thinkingLevel: "high" },
    { type: "set_thinking_level", level: "high" },
    { type: "set_permission_mode", mode: "yolo" },
    { type: "compact", customInstructions: "保留资产" },
  ]) expect(parseCommand(JSON.stringify(ok))).toEqual(ok);

  for (const bad of [
    Buffer.from("not-string"), "{bad-json",
    JSON.stringify({ type: "prompt", text: "a", attachments: ["a1"] }),
    JSON.stringify({ type: "set_model", provider: "p", modelId: "m", thinkingLevel: "invalid" }),
    JSON.stringify({ type: "set_model", provider: "", modelId: "m" }),
    JSON.stringify({ type: "set_model", provider: "test" }),
    JSON.stringify({ type: "set_thinking_level", level: "invalid" }),
    JSON.stringify({ type: "set_permission_mode", mode: "admin" }),
    JSON.stringify({ type: "bash", command: "ls" }),
    JSON.stringify({ type: "ui_response", response: { id: "u1" } }),
    JSON.stringify({ type: "ui_response", response: { type: "extension_ui_response", id: "u1", cancelled: false } }),
    JSON.stringify({ type: "prompt", text: "t", images: [{}] }),
    JSON.stringify({ type: "abort", extra: true }),
  ]) expect(() => parseCommand(bad)).toThrow();

  expect(parseLastSeq(undefined)).toBeUndefined();
  expect(parseLastSeq("0")).toBe(0);
  expect(parseLastSeq("29")).toBe(29);
  for (const v of ["", "-1", "1.5", "1e4", "9007199254740992"]) expect(() => parseLastSeq(v)).toThrow();
});

test("wsRoutes 处理 426、非法帧/Stderr 截断与 1013/1011 关闭码", async () => {
  expect((await wsRoutes(async () => ({} as LiveSession)).request("/ws/sessions/s1")).status).toBe(426);
  let capturedSend!: (frame: WsServerMessage) => void;
  const { wsBase, sockets } = await startGw(async () => ({
    subscribe: async (_seq: number | undefined, send: (f: WsServerMessage) => void) => { capturedSend = send; return () => {}; },
    dispatch: vi.fn(async () => { throw new Error("A".repeat(600) + "Stderr: secret trace"); }),
  } as unknown as LiveSession));

  const ws1 = new WebSocket(`${wsBase}/ws/sessions/s1`), received: WsServerMessage[] = [];
  cleanups.push(() => { if (ws1.readyState === WebSocket.OPEN) ws1.terminate(); });
  ws1.on("message", (d) => received.push(JSON.parse(d.toString())));
  await once(ws1, "open");
  ws1.send(Buffer.from([1, 2, 3])); ws1.send("{not json"); ws1.send(JSON.stringify({ type: "abort", extra: 1 })); ws1.send(JSON.stringify({ type: "abort" }));
  await expect.poll(() => received).toHaveLength(4);
  expect(received.slice(0, 3)).toEqual(Array(3).fill({ type: "command_error", message: "无效的会话命令" }));
  const cmdErr = received[3] as Extract<WsServerMessage, { type: "command_error" }>;
  expect(cmdErr.command).toBe("abort"); expect(cmdErr.message).not.toContain("Stderr:"); expect(cmdErr.message).toHaveLength(512);

  Object.defineProperty([...sockets.clients][0], "bufferedAmount", { get: () => 17 * 1024 * 1024, configurable: true });
  const c1013 = once(ws1, "close") as Promise<[number]>;
  capturedSend({ type: "ui_resolved", id: "x" });
  expect((await c1013)[0]).toBe(1013);

  const { wsBase: errBase } = await startGw(async () => ({ subscribe: async () => { throw new Error("boom"); }, dispatch: async () => {} } as unknown as LiveSession));
  const ws2 = new WebSocket(`${errBase}/ws/sessions/s2`);
  cleanups.push(() => { if (ws2.readyState === WebSocket.OPEN) ws2.terminate(); });
  expect(((await once(ws2, "close")) as [number])[0]).toBe(1011);
});

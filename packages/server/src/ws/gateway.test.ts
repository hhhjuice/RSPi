import { once } from "node:events";
import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import type { WsServerMessage } from "@rspi/protocol";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { LiveSession } from "../sessions/live-session.js";
import { parseCommand, parseLastSeq, wsRoutes } from "./gateway.js";

test("只接收协议定义的 WS 命令和完整的审批结果", () => {
  const prompt = { type: "prompt", text: "分析", files: ["inputs/scene.tif"], mode: "steer" };
  expect(parseCommand(JSON.stringify(prompt))).toEqual(prompt);
  expect(() => parseCommand(JSON.stringify({ ...prompt, attachments: ["a1"] }))).toThrow();
  const model = { type: "set_model", provider: "p", modelId: "m", thinkingLevel: "high" };
  expect(parseCommand(JSON.stringify(model))).toEqual(model);
  expect(() => parseCommand(JSON.stringify({ ...model, thinkingLevel: "invalid" }))).toThrow();
  expect(parseCommand(JSON.stringify({ type: "set_thinking_level", level: "high" }))).toEqual({
    type: "set_thinking_level",
    level: "high",
  });
  expect(parseCommand(JSON.stringify({ type: "set_permission_mode", mode: "yolo" }))).toEqual({
    type: "set_permission_mode",
    mode: "yolo",
  });
  expect(parseCommand(JSON.stringify({ type: "compact", customInstructions: "保留资产" }))).toMatchObject({ type: "compact" });
  expect(() => parseCommand('{"type":"set_thinking_level","level":"invalid"}')).toThrow();
  expect(() => parseCommand('{"type":"set_permission_mode","mode":"admin"}')).toThrow();
  expect(() => parseCommand('{"type":"bash","command":"ls"}')).toThrow();
  expect(() => parseCommand('{"type":"ui_response","response":{"id":"u1"}}')).toThrow();
  expect(() => parseCommand('{"type":"set_model","provider":"test"}')).toThrow();
  expect(() => parseCommand('{"type":"prompt","text":"t","images":[{}]}')).toThrow();
});

test("重连游标必须是非负安全整数", () => {
  expect(parseLastSeq(undefined)).toBeUndefined();
  expect(parseLastSeq("0")).toBe(0);
  expect(parseLastSeq("29")).toBe(29);
  for (const value of ["", "-1", "1.5", "1e4", "9007199254740992"]) {
    expect(() => parseLastSeq(value)).toThrow();
  }
  expect(() => parseCommand(Buffer.from("not-string"))).toThrow();
  expect(() => parseCommand("{bad-json")).toThrow();
  expect(() => parseCommand(JSON.stringify({ type: "abort", extra: true }))).toThrow();
  expect(() => parseCommand(JSON.stringify({ type: "ui_response", response: { type: "extension_ui_response", id: "u1", cancelled: false } }))).toThrow();
  expect(() => parseCommand(JSON.stringify({ type: "set_model", provider: "", modelId: "m" }))).toThrow();
});

const closeCallbacks: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closeCallbacks.length) await closeCallbacks.pop()!();
});

async function startGatewayServer(openSession: (id: string) => Promise<LiveSession>) {
  const app = wsRoutes(openSession);
  const sockets = new WebSocketServer({ noServer: true });
  const server = createAdaptorServer({ fetch: app.fetch, websocket: { server: sockets }, overrideGlobalObjects: false }) as Server;
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  closeCallbacks.push(async () => {
    for (const c of sockets.clients) c.terminate();
    server.closeAllConnections();
    await new Promise<void>(ok => server.close(() => ok()));
  });
  return { baseUrl: `http://127.0.0.1:${address.port}`, wsBase: `ws://127.0.0.1:${address.port}`, sockets };
}

test("wsRoutes 处理非 Upgrade 426、二进制/非法命令错误、Stderr 剥离截断以及 1011/1013 关闭码", async () => {
  const app = wsRoutes(async () => ({} as LiveSession));
  expect((await app.request("/ws/sessions/s1")).status).toBe(426);

  // 1. command_error（二进制帧/坏 JSON/额外字段）与 Stderr 剥离 + 512 字符截断
  const dispatch = vi.fn(async () => {
    throw new Error("A".repeat(600) + "Stderr: secret internal stderr trace");
  });
  let capturedSend!: (frame: WsServerMessage) => void;
  const { wsBase, sockets } = await startGatewayServer(async () => ({
    subscribe: async (_seq: number | null, send: (frame: WsServerMessage) => void) => {
      capturedSend = send;
      return () => {};
    },
    dispatch,
  } as unknown as LiveSession));

  const ws1 = new WebSocket(`${wsBase}/ws/sessions/s1`);
  closeCallbacks.push(() => { if (ws1.readyState === WebSocket.OPEN) ws1.terminate(); });
  const received1: WsServerMessage[] = [];
  ws1.on("message", d => received1.push(JSON.parse(d.toString())));
  await once(ws1, "open");

  ws1.send(Buffer.from([1, 2, 3]));
  ws1.send("{not json");
  ws1.send(JSON.stringify({ type: "abort", extra: 1 }));
  ws1.send(JSON.stringify({ type: "abort" }));
  await expect.poll(() => received1).toHaveLength(4);
  expect(received1.slice(0, 3)).toEqual([
    { type: "command_error", message: "无效的会话命令" },
    { type: "command_error", message: "无效的会话命令" },
    { type: "command_error", message: "无效的会话命令" },
  ]);
  expect(received1[3]).toMatchObject({ type: "command_error", command: "abort" });
  const cmdErr = received1[3] as Extract<WsServerMessage, { type: "command_error" }>;
  expect(cmdErr.message).not.toContain("Stderr:");
  expect(cmdErr.message).toHaveLength(512);

  // 2. bufferedAmount > 16MB 触发 1013 关闭码
  const serverSocket = Array.from(sockets.clients)[0];
  Object.defineProperty(serverSocket, "bufferedAmount", { get: () => 17 * 1024 * 1024, configurable: true });
  const closed1013 = once(ws1, "close") as Promise<[number, Buffer]>;
  capturedSend({ type: "ui_resolved", id: "x" });
  expect((await closed1013)[0]).toBe(1013);

  // 3. subscribe 异步失败触发 1011 关闭码
  const { wsBase: wsErrBase } = await startGatewayServer(async () => ({
    subscribe: async () => { throw new Error("recovery boom"); },
    dispatch: async () => {},
  } as unknown as LiveSession));
  const ws2 = new WebSocket(`${wsErrBase}/ws/sessions/s2`);
  closeCallbacks.push(() => { if (ws2.readyState === WebSocket.OPEN) ws2.terminate(); });
  const closed1011 = once(ws2, "close") as Promise<[number, Buffer]>;
  expect((await closed1011)[0]).toBe(1011);
});

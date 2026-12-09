import { upgradeWebSocket } from "@hono/node-server";
import type { WsClientMessage, WsServerMessage } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { LiveSession } from "../sessions/live-session.js";

const text = Type.String({ minLength: 1 }), rpcId = Type.Optional(text), closed = { additionalProperties: false } as const;
const thinkingLevel = Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => Type.Literal(l)));
const uiId = { type: Type.Literal("extension_ui_response"), id: text };
const commands = Type.Union([
  Type.Object({ type: Type.Literal("prompt"), text: Type.String(), images: Type.Optional(Type.Array(Type.Object({ type: Type.Literal("image"), data: text, mimeType: text }))), files: Type.Optional(Type.Array(text)), mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])) }, closed),
  Type.Object({ type: Type.Literal("abort"), id: rpcId }, closed),
  Type.Object({ type: Type.Literal("set_model"), id: rpcId, provider: text, modelId: text, thinkingLevel: Type.Optional(thinkingLevel) }, closed),
  Type.Object({ type: Type.Literal("set_thinking_level"), id: rpcId, level: thinkingLevel }, closed),
  Type.Object({ type: Type.Literal("set_permission_mode"), mode: Type.Union([Type.Literal("default"), Type.Literal("yolo")]) }, closed),
  Type.Object({ type: Type.Literal("compact"), id: rpcId, customInstructions: Type.Optional(Type.String()) }, closed),
  Type.Object({ type: Type.Literal("ui_response"), response: Type.Union([Type.Object({ ...uiId, value: Type.String() }, closed), Type.Object({ ...uiId, confirmed: Type.Boolean() }, closed), Type.Object({ ...uiId, cancelled: Type.Literal(true) }, closed)]) }, closed),
]);

export function parseCommand(data: unknown): WsClientMessage {
  if (typeof data !== "string") throw new Error("WebSocket 仅接收 JSON 文本");
  const cmd: unknown = JSON.parse(data);
  if (!Value.Check(commands, cmd)) throw new Error("无效的会话命令");
  return cmd as WsClientMessage;
}

export function parseLastSeq(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seq = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seq)) throw new HTTPException(400, { message: "无效的 lastSeq" });
  return seq;
}

export function wsRoutes(openSession: (id: string) => Promise<LiveSession>) {
  const app = new Hono();
  app.get("/ws/sessions/:id", async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw new HTTPException(426, { message: "需要升级为 WebSocket 连接" });
    const lastSeq = parseLastSeq(c.req.query("lastSeq")), lastEntryId = c.req.query("lastEntryId");
    const live = await openSession(c.req.param("id")), conn = new AbortController();
    return upgradeWebSocket(c, {
      onOpen(_e, socket) {
        const send = (frame: WsServerMessage, rawJson?: string) => {
          if (socket.readyState !== 1) return;
          if (socket.raw && "bufferedAmount" in socket.raw && Number(socket.raw.bufferedAmount) > 16 * 1024 * 1024) { socket.close(1013, "Reconnect to replay"); return; }
          socket.send(rawJson ?? JSON.stringify(frame));
          if (frame.type === "session_state" && frame.state.status === "reclaimed") socket.close(1001, "Session reclaimed");
        };
        void live.subscribe(lastSeq, send, lastEntryId, conn.signal).catch(() => { if (!conn.signal.aborted) socket.close(1011, "Session recovery failed"); });
      },
      onMessage(e, socket) {
        let cmd: WsClientMessage;
        try { cmd = parseCommand(e.data); } catch { socket.send(JSON.stringify({ type: "command_error", message: "无效的会话命令" } satisfies WsServerMessage)); return; }
        void live.dispatch(cmd).catch((err: unknown) => {
          if (socket.readyState !== 1) return;
          const message = err instanceof Error ? err.message.split("Stderr:")[0].slice(0, 512) : "RPC 命令失败";
          socket.send(JSON.stringify({ type: "command_error", command: cmd.type, message } satisfies WsServerMessage));
        });
      },
      onClose() { conn.abort(); },
      onError(_e, socket) { conn.abort(); socket.close(1011, "WebSocket error"); },
    });
  });
  return app;
}

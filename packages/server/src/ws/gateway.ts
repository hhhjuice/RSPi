import { upgradeWebSocket } from "@hono/node-server";
import type { WsClientMessage, WsServerMessage } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { LiveSession } from "../sessions/live-session.js";

const text = Type.String({ minLength: 1 });
const rpcId = Type.Optional(text);
const image = Type.Object({ type: Type.Literal("image"), data: text, mimeType: text });
const thinkingLevel = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
const permissionMode = Type.Union([Type.Literal("default"), Type.Literal("yolo")]);
const uiId = { type: Type.Literal("extension_ui_response"), id: text };
const closed = { additionalProperties: false } as const;
const commands = Type.Union([
  Type.Object({
    type: Type.Literal("prompt"), text: Type.String(), images: Type.Optional(Type.Array(image)),
    attachments: Type.Optional(Type.Array(text)),
    files: Type.Optional(Type.Array(text)),
    mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
  }, closed),
  Type.Object({ type: Type.Literal("abort"), id: rpcId }, closed),
  Type.Object({
    type: Type.Literal("set_model"), id: rpcId, provider: text, modelId: text,
    thinkingLevel: Type.Optional(thinkingLevel),
  }, closed),
  Type.Object({ type: Type.Literal("set_thinking_level"), id: rpcId, level: thinkingLevel }, closed),
  Type.Object({ type: Type.Literal("set_permission_mode"), mode: permissionMode }, closed),
  Type.Object({ type: Type.Literal("compact"), id: rpcId, customInstructions: Type.Optional(Type.String()) }, closed),
  Type.Object({ type: Type.Literal("ui_response"), response: Type.Union([
    Type.Object({ ...uiId, value: Type.String() }, closed),
    Type.Object({ ...uiId, confirmed: Type.Boolean() }, closed),
    Type.Object({ ...uiId, cancelled: Type.Literal(true) }, closed),
  ]) }, closed),
]);

export function parseCommand(data: unknown): WsClientMessage {
  if (typeof data !== "string") throw new Error("WebSocket 仅接收 JSON 文本");
  const command: unknown = JSON.parse(data);
  if (!Value.Check(commands, command)) throw new Error("无效的会话命令");
  return command;
}

export function parseLastSeq(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seq = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seq)) {
    throw new HTTPException(400, { message: "无效的 lastSeq" });
  }
  return seq;
}

export function wsRoutes(openSession: (id: string) => Promise<LiveSession>) {
  const app = new Hono();
  app.get("/ws/sessions/:id", async c => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      throw new HTTPException(426, { message: "需要升级为 WebSocket 连接" });
    }
    const lastSeq = parseLastSeq(c.req.query("lastSeq"));
    const lastEntryId = c.req.query("lastEntryId");
    const live = await openSession(c.req.param("id"));
    const connection = new AbortController();
    return upgradeWebSocket(c, {
      onOpen(_event, socket) {
        const send = (frame: WsServerMessage) => {
          if (socket.readyState !== 1) return;
          const raw = socket.raw;
          if (raw && "bufferedAmount" in raw && Number(raw.bufferedAmount) > 16 * 1024 * 1024) {
            socket.close(1013, "Reconnect to replay");
            return;
          }
          socket.send(JSON.stringify(frame));
          if (frame.type === "session_state" && frame.state.status === "reclaimed") {
            socket.close(1001, "Session reclaimed");
          }
        };
        void live.subscribe(lastSeq, send, lastEntryId, connection.signal).catch(() => {
          if (!connection.signal.aborted) socket.close(1011, "Session recovery failed");
        });
      },
      onMessage(event, socket) {
        // 审批回复和 abort 可以在先前命令仍等待 RPC 时立即送达。
        let command: WsClientMessage;
        try {
          command = parseCommand(event.data);
        } catch {
          socket.send(JSON.stringify({ type: "command_error", message: "无效的会话命令" } satisfies WsServerMessage));
          return;
        }
        void live.dispatch(command).catch((error: unknown) => {
          if (socket.readyState !== 1) return;
          const message = error instanceof Error ? error.message.split("Stderr:")[0].slice(0, 512) : "RPC 命令失败";
          socket.send(JSON.stringify({ type: "command_error", command: command.type, message } satisfies WsServerMessage));
        });
      },
      onClose() { connection.abort(); },
      onError(_event, socket) { connection.abort(); socket.close(1011, "WebSocket error"); },
    });
  });
  return app;
}

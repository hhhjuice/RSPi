import { Buffer } from "node:buffer";
import type { WsServerMessage } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SessionWsClient, type WsConnectionStatus } from "./ws-client.js";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitMessage(frame: WsServerMessage) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  emitDrop(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason: "" } as CloseEvent);
  }
}

describe("SessionWsClient", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("按游标构造 WS URL，异常断开后指数退避重连并携带最新游标", () => {
    let cursor: { lastSeq?: number; lastEntryId?: string } = { lastSeq: 12, lastEntryId: "e5" };
    const statuses: WsConnectionStatus[] = [];
    const received: WsServerMessage[] = [];

    const client = new SessionWsClient({
      sessionId: "s-1",
      baseUrl: "ws://localhost:5173",
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      getCursor: () => cursor,
      onMessage: (msg) => received.push(msg),
      onStatusChange: (status) => statuses.push(status),
      reconnectBaseMs: 1000,
      reconnectMaxMs: 4000,
    });

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe("ws://localhost:5173/ws/sessions/s-1?lastSeq=12&lastEntryId=e5");
    expect(statuses).toEqual(["connecting"]);

    FakeWebSocket.instances[0].emitOpen();
    expect(statuses.at(-1)).toBe("connected");

    cursor = { lastSeq: 25, lastEntryId: "e9" };
    FakeWebSocket.instances[0].emitDrop();
    expect(statuses.at(-1)).toBe("reconnecting");

    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1].url).toBe("ws://localhost:5173/ws/sessions/s-1?lastSeq=25&lastEntryId=e9");

    // 第二次失败退避 2s，第三次失败退避 4s（触达上限）
    FakeWebSocket.instances[1].emitDrop();
    vi.advanceTimersByTime(1999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    FakeWebSocket.instances[2].emitDrop();
    vi.advanceTimersByTime(3999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(4);

    client.close();
  });

  test("定时同步与页面可见/联网事件调用 onSync，且绝不发送非法 WS ping 帧", () => {
    const onSync = vi.fn();
    const client = new SessionWsClient({
      sessionId: "s-2",
      baseUrl: "ws://localhost:5173",
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      getCursor: () => ({}),
      onMessage: () => {},
      onStatusChange: () => {},
      onSync,
      syncIntervalMs: 5000,
    });

    client.connect();
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe("ws://localhost:5173/ws/sessions/s-2");
    ws.emitOpen();

    vi.advanceTimersByTime(5000);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));

    expect(onSync).toHaveBeenCalledTimes(3);
    expect(ws.sent).toEqual([]);

    client.close();
    vi.advanceTimersByTime(10000);
    window.dispatchEvent(new Event("online"));
    expect(onSync).toHaveBeenCalledTimes(3);
  });

  test("收到 session_state reclaimed 后停止自动重连，且合法命令仅在 OPEN 时发送", () => {
    const received: WsServerMessage[] = [];
    const statuses: WsConnectionStatus[] = [];
    const client = new SessionWsClient({
      sessionId: "s-3",
      baseUrl: "ws://localhost:5173",
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      getCursor: () => ({}),
      onMessage: (msg) => received.push(msg),
      onStatusChange: (status) => statuses.push(status),
    });

    client.connect();
    const ws = FakeWebSocket.instances[0];
    expect(client.sendPrompt({ text: "not open yet" })).toBe(false);

    ws.emitOpen();
    expect(client.sendPrompt({ text: "hello", files: ["inputs/a.tif"], mode: "steer" })).toBe(true);
    expect(client.sendAbort()).toBe(true);
    expect(client.sendUiResponse({ type: "extension_ui_response", id: "u1", confirmed: true })).toBe(true);
    expect(ws.sent.map((raw) => JSON.parse(raw))).toEqual([
      { type: "prompt", text: "hello", files: ["inputs/a.tif"], mode: "steer" },
      { type: "abort" },
      { type: "ui_response", response: { type: "extension_ui_response", id: "u1", confirmed: true } },
    ]);

    ws.emitMessage({ type: "session_state", state: { status: "reclaimed", pendingUiCount: 0 } });
    ws.emitDrop(1001);
    vi.advanceTimersByTime(30_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(statuses.at(-1)).toBe("closed");
    expect(received).toHaveLength(1);
  });

  test("多图消息超出 UTF-8 字节上限时发送失败，缩短后可在同一连接上重试", () => {
    const received: WsServerMessage[] = [];
    const client = new SessionWsClient({
      sessionId: "s-4",
      baseUrl: "ws://localhost:5173",
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      getCursor: () => ({}),
      onMessage: (msg) => received.push(msg),
      onStatusChange: () => {},
    });

    const maxPayload = 16 * 1024 * 1024;
    const data = "A".repeat(8 * 1024 * 1024 - 1024);
    const image = { type: "image" as const, data, mimeType: "image/png" };
    const images = [image, image];
    const text = "比较🌏";
    const bytes = Buffer.byteLength(JSON.stringify({ type: "prompt", text, images }));
    const textAtLimit = text + "a".repeat(maxPayload - bytes);

    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    try {
      expect(client.sendPrompt({ text: textAtLimit + "a", images })).toBe(false);
      expect(ws.sent).toHaveLength(0);
      expect(received).toContainEqual({
        type: "command_error",
        command: "prompt",
        message: expect.any(String),
      });

      expect(client.sendPrompt({ text: textAtLimit, images })).toBe(true);
      expect(ws.sent).toHaveLength(1);
      expect(Buffer.byteLength(ws.sent[0])).toBe(maxPayload);
    } finally {
      client.close();
    }
  });
});

import {
  MAX_WS_CLIENT_MESSAGE_BYTES,
  type PermissionMode,
  type RpcExtensionUIResponse,
  type ThinkingLevel,
  type WsClientMessage,
  type WsServerMessage,
} from "@rspi/protocol";

export type WsConnectionStatus =
  | "idle"
  | "dormant"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export interface WsCursor {
  lastSeq?: number;
  lastEntryId?: string;
}

export interface SessionWsClientOptions {
  sessionId: string;
  getCursor: () => WsCursor;
  onMessage: (message: WsServerMessage) => void;
  onStatusChange: (status: WsConnectionStatus) => void;
  onSync?: () => Promise<void> | void;
  baseUrl?: string;
  WebSocketImpl?: typeof WebSocket;
  syncIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

function defaultWsBaseUrl(): string {
  const { protocol, host } = window.location;
  const wsProtocol = protocol === "https:" ? "wss:" : "ws:";
  return `${wsProtocol}//${host}`;
}

export class SessionWsClient {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private disposed = false;
  private reclaimed = false;
  private listenersBound = false;

  private readonly WebSocketCtor: typeof WebSocket;
  private readonly syncIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  constructor(private readonly options: SessionWsClientOptions) {
    this.WebSocketCtor = options.WebSocketImpl ?? globalThis.WebSocket;
    this.syncIntervalMs = options.syncIntervalMs ?? 20_000;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
  }

  private readonly handleOnline = () => {
    if (this.disposed || this.reclaimed) return;
    void this.options.onSync?.();
    if (!this.socket || this.socket.readyState === this.WebSocketCtor.CLOSED) {
      this.reconnectNow();
    }
  };

  private readonly handleVisibility = () => {
    if (this.disposed || this.reclaimed) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void this.options.onSync?.();
    if (!this.socket || this.socket.readyState === this.WebSocketCtor.CLOSED) {
      this.reconnectNow();
    }
  };

  private bindRuntimeListeners() {
    if (this.listenersBound) return;
    this.listenersBound = true;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.handleOnline);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.handleVisibility);
    }
    if (this.options.onSync && this.syncIntervalMs > 0) {
      this.syncTimer = setInterval(() => {
        if (this.disposed || this.reclaimed) return;
        void this.options.onSync?.();
      }, this.syncIntervalMs);
    }
  }

  private unbindRuntimeListeners() {
    if (!this.listenersBound) return;
    this.listenersBound = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.handleOnline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.handleVisibility);
    }
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private buildUrl(): string {
    const base = this.options.baseUrl ?? defaultWsBaseUrl();
    const url = new URL(`/ws/sessions/${encodeURIComponent(this.options.sessionId)}`, base);
    const { lastSeq, lastEntryId } = this.options.getCursor();
    if (lastSeq !== undefined) url.searchParams.set("lastSeq", String(lastSeq));
    if (lastEntryId) url.searchParams.set("lastEntryId", lastEntryId);
    return url.toString();
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect() {
    if (this.disposed || this.reclaimed || this.reconnectTimer !== null) return;
    const delay = Math.min(this.reconnectBaseMs * 2 ** this.attempt, this.reconnectMaxMs);
    this.attempt += 1;
    this.options.onStatusChange("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private openSocket() {
    if (this.disposed || this.reclaimed) return;
    this.clearReconnectTimer();
    this.options.onStatusChange(this.attempt === 0 ? "connecting" : "reconnecting");
    const ws = new this.WebSocketCtor(this.buildUrl());
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws || this.disposed) return;
      this.attempt = 0;
      this.options.onStatusChange("connected");
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws || this.disposed) return;
      if (typeof event.data !== "string") return;
      let frame: WsServerMessage;
      try {
        frame = JSON.parse(event.data) as WsServerMessage;
      } catch {
        return;
      }
      if (frame.type === "session_state" && frame.state.status === "reclaimed") {
        this.reclaimed = true;
        this.clearReconnectTimer();
        this.unbindRuntimeListeners();
      }
      this.options.onMessage(frame);
    };

    ws.onerror = () => {
      // 浏览器会在 onerror 后触发 onclose，统一在 onclose 处理退避重连
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      if (this.disposed || this.reclaimed) {
        this.options.onStatusChange("closed");
        return;
      }
      this.scheduleReconnect();
    };
  }

  connect() {
    if (this.disposed) return;
    this.reclaimed = false;
    this.bindRuntimeListeners();
    this.openSocket();
  }

  reconnectNow() {
    if (this.disposed) return;
    this.reclaimed = false;
    this.attempt = 0;
    this.clearReconnectTimer();
    const existing = this.socket;
    this.socket = null;
    if (existing && existing.readyState !== this.WebSocketCtor.CLOSED) {
      existing.close(1000, "Manual reconnect");
    }
    this.bindRuntimeListeners();
    this.openSocket();
  }

  markReclaimed() {
    this.reclaimed = true;
    this.clearReconnectTimer();
    this.unbindRuntimeListeners();
    const existing = this.socket;
    this.socket = null;
    if (existing && existing.readyState !== this.WebSocketCtor.CLOSED) {
      existing.close(1000, "Session reclaimed");
    }
    this.options.onStatusChange("closed");
  }

  close() {
    this.disposed = true;
    this.clearReconnectTimer();
    this.unbindRuntimeListeners();
    const existing = this.socket;
    this.socket = null;
    if (existing && existing.readyState !== this.WebSocketCtor.CLOSED) {
      existing.close(1000, "Client closed");
    }
    this.options.onStatusChange("closed");
  }

  isDisconnected(): boolean {
    return this.socket === null;
  }

  send(message: WsClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== this.WebSocketCtor.OPEN) return false;
    const payload = JSON.stringify(message);
    if (message.type === "prompt" && new TextEncoder().encode(payload).byteLength > MAX_WS_CLIENT_MESSAGE_BYTES) {
      this.options.onMessage({
        type: "command_error",
        command: message.type,
        message: "消息太大，请减少图片或缩短正文后重试。",
      });
      return false;
    }
    this.socket.send(payload);
    return true;
  }

  sendPrompt(input: {
    text: string;
    attachments?: string[];
    files?: string[];
    images?: Array<{ type: "image"; data: string; mimeType: string }>;
    mode?: "steer" | "followUp";
  }): boolean {
    const payload: Extract<WsClientMessage, { type: "prompt" }> = {
      type: "prompt",
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    };
    return this.send(payload);
  }

  sendAbort(): boolean {
    return this.send({ type: "abort" });
  }

  sendUiResponse(response: RpcExtensionUIResponse): boolean {
    return this.send({ type: "ui_response", response });
  }

  sendSetModel(provider: string, modelId: string, thinkingLevel?: ThinkingLevel): boolean {
    return this.send({ type: "set_model", provider, modelId, thinkingLevel });
  }

  sendSetThinkingLevel(level: ThinkingLevel): boolean {
    return this.send({ type: "set_thinking_level", level });
  }

  sendSetPermissionMode(mode: PermissionMode): boolean {
    return this.send({ type: "set_permission_mode", mode });
  }

  sendCompact(customInstructions?: string): boolean {
    return this.send(
      customInstructions !== undefined
        ? { type: "compact", customInstructions }
        : { type: "compact" },
    );
  }
}

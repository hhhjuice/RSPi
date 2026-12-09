import {
  MAX_WS_CLIENT_MESSAGE_BYTES, type PermissionMode, type RpcExtensionUIResponse,
  type ThinkingLevel, type WsClientMessage, type WsServerMessage,
} from "@rspi/protocol";

export type WsConnectionStatus = "idle" | "dormant" | "connecting" | "connected" | "reconnecting" | "closed";
export interface WsCursor { lastSeq?: number; lastEntryId?: string; }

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

const isPageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export class SessionWsClient {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private disposed = false;
  private reclaimed = false;
  private listenersBound = false;
  private readonly WebSocketCtor: typeof WebSocket;

  constructor(private readonly options: SessionWsClientOptions) {
    this.WebSocketCtor = options.WebSocketImpl ?? globalThis.WebSocket;
  }

  private readonly handleWake = () => {
    if (this.disposed || this.reclaimed || isPageHidden()) return;
    void this.options.onSync?.();
    if (!this.socket || this.socket.readyState === this.WebSocketCtor.CLOSED) this.reconnectNow();
  };

  private toggleListeners(bind: boolean) {
    if (this.listenersBound === bind) return;
    this.listenersBound = bind;
    const method = bind ? "addEventListener" : "removeEventListener";
    if (typeof window !== "undefined") window[method]("online", this.handleWake);
    if (typeof document !== "undefined") document[method]("visibilitychange", this.handleWake);
    if (bind) {
      const interval = this.options.syncIntervalMs ?? 20_000;
      if (this.options.onSync && interval > 0) {
        this.syncTimer = setInterval(() => {
          if (!this.disposed && !this.reclaimed && !isPageHidden()) void this.options.onSync?.();
        }, interval);
      }
    } else if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private buildUrl(): string {
    const base = this.options.baseUrl ?? `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;
    const url = new URL(`/ws/sessions/${encodeURIComponent(this.options.sessionId)}`, base);
    const { lastSeq, lastEntryId } = this.options.getCursor();
    if (lastSeq !== undefined) url.searchParams.set("lastSeq", String(lastSeq));
    if (lastEntryId) url.searchParams.set("lastEntryId", lastEntryId);
    return url.toString();
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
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
      if (this.socket !== ws || this.disposed || typeof event.data !== "string") return;
      let frame: WsServerMessage;
      try { frame = JSON.parse(event.data) as WsServerMessage; } catch { return; }
      if (frame.type === "session_state" && frame.state.status === "reclaimed") {
        this.reclaimed = true;
        this.clearReconnectTimer();
        this.toggleListeners(false);
      }
      this.options.onMessage(frame);
    };
    ws.onerror = () => { /* 浏览器会在 onerror 后触发 onclose，统一在 onclose 处理退避重连 */ };
    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      if (this.disposed || this.reclaimed) { this.options.onStatusChange("closed"); return; }
      if (this.reconnectTimer !== null) return;
      const delay = Math.min((this.options.reconnectBaseMs ?? 1_000) * 2 ** this.attempt++, this.options.reconnectMaxMs ?? 15_000);
      this.options.onStatusChange("reconnecting");
      this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.openSocket(); }, delay);
    };
  }

  connect() {
    if (this.disposed) return;
    this.reclaimed = false;
    this.toggleListeners(true);
    this.openSocket();
  }

  reconnectNow() {
    if (this.disposed) return;
    this.reclaimed = false;
    this.attempt = 0;
    this.clearReconnectTimer();
    const prev = this.socket;
    this.socket = null;
    if (prev && prev.readyState !== this.WebSocketCtor.CLOSED) prev.close(1000, "Manual reconnect");
    this.toggleListeners(true);
    this.openSocket();
  }

  close() {
    this.disposed = true;
    this.clearReconnectTimer();
    this.toggleListeners(false);
    const prev = this.socket;
    this.socket = null;
    if (prev && prev.readyState !== this.WebSocketCtor.CLOSED) prev.close(1000, "Client closed");
    this.options.onStatusChange("closed");
  }

  isDisconnected(): boolean { return this.socket === null; }

  send(message: WsClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== this.WebSocketCtor.OPEN) return false;
    const payload = JSON.stringify(message);
    if (message.type === "prompt" && new TextEncoder().encode(payload).byteLength > MAX_WS_CLIENT_MESSAGE_BYTES) {
      this.options.onMessage({ type: "command_error", command: "prompt", message: "消息太大，请减少图片或缩短正文后重试。" });
      return false;
    }
    this.socket.send(payload);
    return true;
  }

  sendPrompt(input: { text: string; files?: string[]; images?: Array<{ type: "image"; data: string; mimeType: string }>; mode?: "steer" | "followUp" }) {
    return this.send({
      type: "prompt", text: input.text,
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    });
  }
  sendAbort = () => this.send({ type: "abort" });
  sendUiResponse = (response: RpcExtensionUIResponse) => this.send({ type: "ui_response", response });
  sendSetModel = (provider: string, modelId: string, thinkingLevel?: ThinkingLevel) => this.send({ type: "set_model", provider, modelId, thinkingLevel });
  sendSetThinkingLevel = (level: ThinkingLevel) => this.send({ type: "set_thinking_level", level });
  sendSetPermissionMode = (mode: PermissionMode) => this.send({ type: "set_permission_mode", mode });
  sendCompact = (customInstructions?: string) => this.send(customInstructions !== undefined ? { type: "compact", customInstructions } : { type: "compact" });
}

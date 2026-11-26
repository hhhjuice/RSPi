import type { Project, SessionEntry, SessionListItem, WsServerMessage } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, type RestApi } from "@/protocol/rest";
import { useAssetStore } from "./asset-store.js";
import { useChatStore } from "./chat-store.js";
import { usePlanStore } from "./plan-store.js";
import { configureSessionTransport, useSessionStore } from "./session-store.js";
import { useUiRequestStore } from "./ui-request-store.js";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitMessage(frame: WsServerMessage) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

function makeMockApi(overrides: Partial<RestApi> = {}): RestApi {
  const project: Project = { id: "p1", name: "demo", rootPath: "/tmp/demo" };
  const liveSession: SessionListItem = {
    id: "s1",
    projectId: "p1",
    name: "运行中会话",
    updatedAt: "2026-11-26T12:00:00.000Z",
    state: { status: "running", pendingUiCount: 1 },
  };
  const coldSession: SessionListItem = {
    id: "s-cold",
    projectId: "p1",
    name: "已休眠会话",
    updatedAt: "2026-11-26T11:00:00.000Z",
    state: { status: "reclaimed", pendingUiCount: 0 },
  };

  return {
    listProjects: vi.fn(async () => [project]),
    registerProject: vi.fn(async (rootPath, name) => ({ id: "p2", name: name ?? "p2", rootPath })),
    removeProject: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => [liveSession, coldSession]),
    createSession: vi.fn(async (projectId: string, name?: string) => ({
      id: "s-new",
      projectId,
      name,
      updatedAt: "2026-11-26T12:05:00.000Z",
      state: { status: "reclaimed" as const, pendingUiCount: 0 },
    })),
    getSession: vi.fn(async (sid: string) => (sid === "s1" ? liveSession : coldSession)),
    openSession: vi.fn(async (sid: string) => ({
      id: sid,
      projectId: "p1",
      name: "已恢复",
      updatedAt: "2026-11-26T12:05:00.000Z",
      state: { status: "idle" as const, pendingUiCount: 0 },
    })),
    closeSession: vi.fn(async () => undefined),
    getSessionEntries: vi.fn(async () => ({
      entries: [
        {
          type: "message",
          id: "e1",
          parentId: null,
          timestamp: "2026-11-26T12:00:00.000Z",
          message: { role: "user", content: "检查目录", timestamp: 100 },
        } as SessionEntry,
      ],
      leafId: "e1",
    })),
    listAssets: vi.fn(async () => []),
    listTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => ({ taskId: "t1", goal: "g", status: "draft", plan: null, manifest: null })),
    getModelSettings: vi.fn(async () => ({ models: [], defaultModel: null })),
    getMcpSettings: vi.fn(async () => ({
      servers: [{ name: "ers", enabled: true, state: "connected", tools: ["t1"] }],
      errorCount: 0,
    })),
    ...overrides,
  };
}

describe("useSessionStore & event router", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    window.location.hash = "";
    window.localStorage.clear();
    useSessionStore.getState().dispose();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
  });

  afterEach(() => {
    useSessionStore.getState().dispose();
    configureSessionTransport({});
  });

  test("刷新页面按 URL hash 恢复活动会话历史，并携带 lastSeq=0&lastEntryId 恢复挂起审批", async () => {
    const api = makeMockApi();
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });
    window.location.hash = "#/projects/p1/sessions/s1";

    await useSessionStore.getState().bootstrap();

    expect(useSessionStore.getState().activeProjectId).toBe("p1");
    expect(useSessionStore.getState().activeSessionId).toBe("s1");
    expect(useChatStore.getState().items).toHaveLength(1);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe("ws://localhost:5173/ws/sessions/s1?lastSeq=0&lastEntryId=e1");

    const ws = MockWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({
      type: "ui_request",
      request: {
        type: "extension_ui_request",
        id: "appr-1",
        method: "confirm",
        title: "允许执行 bash？",
        message: "echo hi",
      },
    });
    ws.emitMessage({
      type: "session_state",
      state: { status: "running", pendingUiCount: 1, model: { provider: "mock", modelId: "qwen3" } },
    });

    expect(useUiRequestStore.getState().pendingDialogs).toHaveLength(1);
    expect(useUiRequestStore.getState().activeModalId).toBe("appr-1");
    expect(useSessionStore.getState().sessionState?.model).toEqual({ provider: "mock", modelId: "qwen3" });
    expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
  });

  test("选中冷会话走惰性只读浏览不占池槽位，发送消息时自动 openSession 并唤醒发送", async () => {
    const api = makeMockApi();
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });
    window.location.hash = "#/projects/p1/sessions/s-cold";

    await useSessionStore.getState().bootstrap();

    expect(useSessionStore.getState().activeSessionId).toBe("s-cold");
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    expect(api.openSession).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(useChatStore.getState().items).toHaveLength(1);

    const sending = useSessionStore.getState().sendPrompt({ text: "继续分析" });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(api.openSession).toHaveBeenCalledWith("s-cold");

    MockWebSocket.instances[0].emitOpen();
    await expect(sending).resolves.toBe(true);
    expect(MockWebSocket.instances[0].sent.map((s) => JSON.parse(s))).toContainEqual({
      type: "prompt",
      text: "继续分析",
    });
  });

  test("会话池满 503 时保持只读浏览并给出明确错误提示，不创建 WS", async () => {
    const api = makeMockApi({
      openSession: vi.fn(async () => {
        throw new ApiError(503, "活动会话已达上限");
      }),
    });
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });
    window.location.hash = "#/projects/p1/sessions/s-cold";

    await useSessionStore.getState().bootstrap();
    const ok = await useSessionStore.getState().sendPrompt({ text: "尝试唤醒" });

    expect(ok).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    expect(useSessionStore.getState().lastError).toContain("活动会话已达上限");
    expect(useUiRequestStore.getState().notifications.at(-1)?.level).toBe("warning");
  });

  test("事件路由同步更新侧栏状态、会话名称、资产/计划条目与错误通知", async () => {
    const api = makeMockApi();
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });
    window.location.hash = "#/projects/p1/sessions/s1";
    await useSessionStore.getState().bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();

    ws.emitMessage({
      type: "event",
      seq: 10,
      payload: { type: "session_info_changed", name: "洪水淹没核验" },
    });
    ws.emitMessage({
      type: "event",
      seq: 11,
      payload: {
        type: "entry_appended",
        entry: {
          type: "custom",
          customType: "rspi-asset",
          id: "e-asset-1",
          parentId: "e1",
          timestamp: "2026-11-26T12:01:00.000Z",
          data: { assetId: "a1", kind: "raster", localPath: "data/scene.tif" },
        },
      },
    });
    ws.emitMessage({
      type: "session_state",
      state: { status: "idle", pendingUiCount: 2 },
    });
    ws.emitMessage({
      type: "command_error",
      command: "compact",
      message: "会话正在压缩",
    });

    const state = useSessionStore.getState();
    expect(state.lastSeq).toBe(11);
    expect(state.lastEntryId).toBe("e-asset-1");
    expect(state.sessions.find((s) => s.id === "s1")).toMatchObject({
      name: "洪水淹没核验",
      state: { status: "idle", pendingUiCount: 2 },
    });
    expect(useAssetStore.getState().assetsById.a1?.localPath).toBe("data/scene.tif");
    expect(state.lastError).toBe("会话正在压缩");
    expect(useUiRequestStore.getState().notifications.at(-1)).toMatchObject({
      message: "会话正在压缩",
      level: "error",
    });
  });
});

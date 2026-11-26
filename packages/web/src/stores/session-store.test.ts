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

  test("收到 session_state reclaimed 后保持 dormant 且 reconnect/sendPrompt 必须重走 openSession 预检", async () => {
    const openSession = vi.fn(async () => {
      throw new ApiError(503, "活动会话已达上限");
    });
    const api = makeMockApi({ openSession });
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });
    window.location.hash = "#/projects/p1/sessions/s1";
    await useSessionStore.getState().bootstrap();

    const ws = MockWebSocket.instances[0];
    ws.emitOpen();
    // 服务端发送 reclaimed 并立即关闭连接（模拟 gateway.ts:66-68）
    ws.emitMessage({ type: "session_state", state: { status: "reclaimed", pendingUiCount: 0 } });
    ws.close(1001, "Session reclaimed");

    expect(useSessionStore.getState().connectionStatus).toBe("dormant");

    // 点击重连必须先走 openSession 预检，遇 503 不得绕过预检直接新建 WS
    useSessionStore.getState().reconnect();
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith("s1"));
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
  });

  test("断线重连后收到 pendingUiCount=0 清理幽灵审批，command_error 与重连重放解锁提交态", async () => {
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
      type: "ui_request",
      request: {
        type: "extension_ui_request",
        id: "ghost-1",
        method: "confirm",
        title: "审批",
        message: "echo 1",
      },
    });
    useSessionStore.getState().respondUi({
      type: "extension_ui_response",
      id: "ghost-1",
      confirmed: true,
    });
    expect(useUiRequestStore.getState().submittingIds["ghost-1"]).toBe(true);

    // 服务端返回 command_error 时应解除 submittingIds 锁
    ws.emitMessage({ type: "command_error", command: "ui_response", message: "答复失败" });
    expect(useUiRequestStore.getState().submittingIds["ghost-1"]).toBeUndefined();

    // 另一标签页答复导致重连后 session_state.pendingUiCount 归零，应清除残留幽灵对话框
    ws.emitMessage({ type: "session_state", state: { status: "idle", pendingUiCount: 0 } });
    expect(useUiRequestStore.getState().pendingDialogs).toEqual([]);
    expect(useUiRequestStore.getState().activeModalId).toBeNull();
  });

  test("StrictMode 双启动 dispose 取消旧 bootstrap，且冷会话唤醒期间切换会话不串发消息", async () => {
    let resolveProjects!: (projects: Project[]) => void;
    const listProjects = vi.fn(
      () =>
        new Promise<Project[]>((resolve) => {
          resolveProjects = resolve;
        }),
    );
    let resolveOpen!: (item: SessionListItem) => void;
    const openSession = vi.fn(
      () =>
        new Promise<SessionListItem>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const api = makeMockApi({ listProjects, openSession });
    configureSessionTransport({
      api,
      WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      wsBaseUrl: "ws://localhost:5173",
    });

    const firstBoot = useSessionStore.getState().bootstrap();
    useSessionStore.getState().dispose();
    resolveProjects([{ id: "p1", name: "stale", rootPath: "/tmp/stale" }]);
    await firstBoot;
    expect(useSessionStore.getState().projects).toEqual([]);

    // 恢复正常列表，选中冷会话 s-cold，在 openSession 挂起期间切到 s1
    listProjects.mockImplementation(async () => [{ id: "p1", name: "demo", rootPath: "/tmp/demo" }]);
    window.location.hash = "#/projects/p1/sessions/s-cold";
    await useSessionStore.getState().bootstrap();

    const sending = useSessionStore.getState().sendPrompt({ text: "不应发到 s1" });
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith("s-cold"));

    const switchPromise = useSessionStore.getState().selectSession("s1");
    await switchPromise;
    MockWebSocket.instances[0].emitOpen();

    resolveOpen({
      id: "s-cold",
      projectId: "p1",
      name: "已休眠会话",
      updatedAt: "2026-11-26T12:05:00.000Z",
      state: { status: "idle", pendingUiCount: 0 },
    });
    await expect(sending).resolves.toBe(false);
    expect(MockWebSocket.instances[0].sent).toEqual([]);
  });
});

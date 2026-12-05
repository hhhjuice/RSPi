import type { GeoAsset, Plan, Project, SessionEntry, SessionListItem, WsServerMessage } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, restApi, type RestApi } from "@/protocol/rest";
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
    ...restApi,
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
    updateSession: vi.fn(async (sid: string, patch: { name?: string; archived?: boolean }) => ({
      ...(sid === "s1" ? liveSession : coldSession),
      ...patch,
    })),
    deleteSession: vi.fn(async () => undefined),
    getSessionCommands: vi.fn(async () => ({ commands: [] })),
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function configureMockTransport(api: RestApi) {
  configureSessionTransport({
    api,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    wsBaseUrl: "ws://localhost:5173",
    sidebarRefreshMs: 0,
  });
}

function emitApproval(socket: MockWebSocket, id: string) {
  socket.emitMessage({
    type: "ui_request",
    request: { type: "extension_ui_request", id, method: "confirm", title: id, message: id },
  });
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

  test("授予信任后刷新项目及 MCP，并保留运行中的连接和审批", async () => {
    const previous: Project = { id: "p1", name: "demo", rootPath: "/tmp/demo", needsTrust: true };
    const trusted = { ...previous, needsTrust: false, trusted: true };
    const child: Project = { id: "child", name: "child", rootPath: "/tmp/demo/child", trusted: true };
    const listProjects = vi.fn().mockResolvedValueOnce([previous]).mockResolvedValue([trusted, child]);
    const api = makeMockApi({ listProjects, setProjectTrust: vi.fn(async () => trusted) });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    emitApproval(socket, "keep");
    expect(await store.trustProject("p1", true)).toBe(true);
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    expect(api.openSession).not.toHaveBeenCalled();
    expect(useUiRequestStore.getState().pendingDialogs).toMatchObject([{ id: "keep" }]);
    await vi.waitFor(() => expect(useSessionStore.getState().projects).toEqual([trusted, child]));
  });

  test("启动时晚到的全局 MCP 响应和上个项目的响应均不会覆盖当前项目", async () => {
    type Report = Awaited<ReturnType<RestApi["getMcpSettings"]>>;
    const global = deferred<Report>();
    const first = deferred<Report>();
    const second = deferred<Report>();
    const getMcpSettings = (id?: string) => (id === "p1" ? first : id === "p2" ? second : global).promise;
    configureMockTransport(makeMockApi({ getMcpSettings, listSessions: async () => [] }));
    const store = useSessionStore.getState();
    await store.bootstrap();
    await store.selectProject("p2");
    second.resolve({ servers: [{ name: "local", enabled: true, state: "connected", tools: [] }], errorCount: 0 });
    await vi.waitFor(() => expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 }));
    first.resolve({ servers: [], errorCount: 1 });
    global.resolve({ servers: [], errorCount: 2 });
    await Promise.resolve();
    expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
  });

  test("REST 旧快照不会覆盖活动连接收到的新审批或错误回收会话", async () => {
    const api = makeMockApi();
    const initial = await api.getSession("s1");
    const sync = deferred<SessionListItem>();
    const list = deferred<SessionListItem[]>();
    configureMockTransport({
      ...api,
      getSession: vi.fn(async () => sync.promise).mockResolvedValueOnce(initial),
      listSessions: vi.fn(async () => list.promise).mockResolvedValueOnce([initial]),
    });
    const store = useSessionStore.getState();
    await store.bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    window.dispatchEvent(new Event("online"));
    const refreshing = store.refreshSessions();
    emitApproval(socket, "new");
    socket.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1 } });
    sync.resolve({ ...initial, state: { status: "idle", pendingUiCount: 0 } });
    list.resolve([
      { ...initial, state: { status: "reclaimed" } },
      { ...initial, id: "another", state: { status: "idle", pendingUiCount: 2 } },
    ]);
    await refreshing;
    expect(useUiRequestStore.getState().pendingDialogs.map((dialog) => dialog.id)).toEqual(["new"]);
    expect(useSessionStore.getState()).toMatchObject({
      connectionStatus: "connected",
      sessionState: { status: "running", pendingUiCount: 1 },
      sessions: [
        { id: "s1", state: { status: "running", pendingUiCount: 1 } },
        { id: "another", state: { status: "idle", pendingUiCount: 2 } },
      ],
    });
  });

  test("重连只保留服务端重放的审批，并恢复其弹窗", async () => {
    configureMockTransport(makeMockApi());
    const store = useSessionStore.getState();
    await store.bootstrap();
    const first = MockWebSocket.instances[0];
    first.emitOpen();
    emitApproval(first, "handled");
    emitApproval(first, "remaining");
    expect(store.respondUi({ type: "extension_ui_response", id: "handled", confirmed: true })).toBe(true);
    first.close(1006);
    store.reconnect();
    const reconnect = MockWebSocket.instances[1];
    reconnect.emitOpen();
    reconnect.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1 } });
    emitApproval(reconnect, "remaining");
    expect(useUiRequestStore.getState()).toMatchObject({
      pendingDialogs: [{ id: "remaining" }],
      activeModalId: null,
      submittingIds: {},
    });
  });

  test("项目资源和 MCP 可以晚于会话选择加载，REST 快照保留实时更新", async () => {
    const assets = deferred<Awaited<ReturnType<RestApi["listAssets"]>>>();
    const tasks = deferred<Awaited<ReturnType<RestApi["listTasks"]>>>();
    const mcp = deferred<Awaited<ReturnType<RestApi["getMcpSettings"]>>>();
    const api = makeMockApi({
      listAssets: async () => assets.promise,
      listTasks: async () => tasks.promise,
      getMcpSettings: async () => mcp.promise,
    });
    configureMockTransport(api);
    await useSessionStore.getState().bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    socket.emitMessage({
      type: "event",
      seq: 10,
      payload: {
        type: "entry_appended",
        entry: {
          type: "custom", id: "e2", parentId: "e1", timestamp: "2026-11-26T12:00:01Z",
          customType: "rspi-asset", data: { assetId: "a1", kind: "raster", localPath: "live.tif" },
        },
      },
    });
    assets.resolve([
      { assetId: "a1", kind: "raster", localPath: "old.tif" },
      { assetId: "a2", kind: "vector" },
    ]);
    tasks.resolve([{ taskId: "t1", goal: "g", status: "draft" }]);
    mcp.resolve({ servers: [{ name: "demo", enabled: true, state: "connected", tools: [] }], errorCount: 0 });
    await vi.waitFor(() => {
      expect(api.getTask).toHaveBeenCalledWith("p1", "t1");
      expect(usePlanStore.getState().tasks.map((task) => task.taskId)).toEqual(["t1"]);
      expect(useAssetStore.getState().assetsById).toMatchObject({
        a1: { localPath: "live.tif" }, a2: { kind: "vector" },
      });
      expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
    });
  });

  test("切回旧会话及恢复历史时，账本、计划和报告保留项目较新版本", async () => {
    const oldAsset: GeoAsset = { assetId: "a1", kind: "raster", dataRole: "metadata" };
    const currentAsset: GeoAsset = { ...oldAsset, dataRole: "quantitative", spatial: { crs: "EPSG:32615", frame: "projected" },
      remoteRefs: { lab: { server: "lab", handle: "remote:a1", status: "ready" } } };
    const oldPlan: Plan = { taskId: "t1", goal: "勘查", status: "draft", steps: [], revisions: [], inputs: [] };
    const currentPlan: Plan = { ...oldPlan, status: "done" };
    const report = (summary: string) => ({ taskId: "t1", path: "outputs/t1/report.md", summary });
    const makeEntry = (customType: string, data: unknown): SessionEntry => ({
      type: "custom", customType, data, id: customType, parentId: null, timestamp: "2026-11-01T00:00:00Z",
    } as SessionEntry);
    const history = [makeEntry("rspi-asset", oldAsset), makeEntry("rspi-plan", oldPlan), makeEntry("rspi-report", report("草稿"))];
    const assets = deferred<GeoAsset[]>();
    const detail = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    const api = makeMockApi({
      listAssets: vi.fn(async () => assets.promise),
      listTasks: vi.fn(async () => [currentPlan]),
      getTask: vi.fn(async () => detail.promise),
      getSessionEntries: vi.fn(async sid => ({ entries: sid === "s1" ? history : [], leafId: null })),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();
    expect(useAssetStore.getState().assetsById.a1).toMatchObject(oldAsset);
    assets.resolve([currentAsset]);
    detail.resolve({ ...currentPlan, plan: currentPlan, manifest: { report: report("终稿") } });
    const verifyCurrent = () => {
      expect(useAssetStore.getState().assetsById.a1).toEqual(currentAsset);
      expect(usePlanStore.getState().plansByTaskId.t1.status).toBe("done");
      expect(usePlanStore.getState().tasks[0].status).toBe("done");
      expect(usePlanStore.getState().reportsByTaskId.t1.summary).toBe("终稿");
    };
    await vi.waitFor(verifyCurrent);
    await store.selectSession("s-cold");
    await store.selectSession("s1");
    verifyCurrent();
    const socket = MockWebSocket.instances.at(-1)!;
    socket.emitOpen();
    socket.emitMessage({ type: "history", entries: history, seq: 42, leafId: null });
    verifyCurrent();
    socket.emitMessage({ type: "event", replayed: true, seq: 43, payload: { type: "entry_appended", entry: history[0] } });
    verifyCurrent();
    const freshAsset = { ...currentAsset, notes: "另一个活动会话刚补充的注释" };
    vi.mocked(api.listAssets).mockResolvedValue([freshAsset]);
    // After all replay frames, the handshake state triggers one current ledger read.
    socket.emitMessage({ type: "session_state", state: { status: "idle" } });
    await vi.waitFor(() => expect(useAssetStore.getState().assetsById.a1).toEqual(freshAsset));
  });

  test("任务详情读取中收到实时计划和报告时，慢响应仅补入未变化的字段", async () => {
    const plan: Plan = { taskId: "t1", goal: "勘查", status: "draft", steps: [], revisions: [], inputs: [] };
    const latest = { ...plan, status: "done" };
    const slow = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    const api = makeMockApi({
      listTasks: async () => [plan],
      getTask: vi.fn(async () => slow.promise),
    });
    configureMockTransport(api);
    await useSessionStore.getState().bootstrap();
    await vi.waitFor(() => expect(api.getTask).toHaveBeenCalledWith("p1", "t1"));
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    const report = { taskId: "t1", path: "outputs/t1/report.md", summary: "在线报告" };
    for (const [customType, data] of [["rspi-plan", latest], ["rspi-report", report]] as const) {
      socket.emitMessage({ type: "event", seq: 11, payload: { type: "entry_appended", entry: {
        type: "custom", id: customType, parentId: null, timestamp: "2026-11-26T00:00:00Z", customType, data,
      } } });
    }
    slow.resolve({ ...plan, plan, manifest: { report: { ...report, summary: "旧报告" } } });
    await slow.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(usePlanStore.getState().plansByTaskId.t1.status).toBe("done");
    expect(usePlanStore.getState().tasks[0].status).toBe("done");
    expect(usePlanStore.getState().reportsByTaskId.t1.summary).toBe("在线报告");
  });

  test("切换项目后丢弃先前项目的资源和任务详情", async () => {
    const oldAssets = deferred<Awaited<ReturnType<RestApi["listAssets"]>>>();
    const oldTask = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    const api = makeMockApi({
      listSessions: async () => [],
      listAssets: async (projectId) => projectId === "p1" ? oldAssets.promise : [{ assetId: "new", kind: "raster" }],
      listTasks: async (projectId) => projectId === "p1" ? [{ taskId: "old", goal: "old", status: "draft" }] : [],
      getTask: vi.fn(async () => oldTask.promise),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.selectProject("p1");
    oldAssets.resolve([{ assetId: "old", kind: "vector" }]);
    await vi.waitFor(() => expect(api.getTask).toHaveBeenCalledWith("p1", "old"));
    await store.selectProject("p2");
    oldTask.resolve({ taskId: "old", goal: "late", status: "draft", plan: null, manifest: null });
    await vi.waitFor(() => expect(useAssetStore.getState().assets.map((asset) => asset.assetId)).toEqual(["new"]));
    expect(usePlanStore.getState().tasks).toEqual([]);
  });

  test("项目的旧会话列表返回时保留随后创建的会话选择", async () => {
    const pendingList = deferred<SessionListItem[]>();
    const base = makeMockApi();
    const api = makeMockApi({
      listSessions: async () => pendingList.promise,
      getSession: (id) => id === "s-new" ? base.createSession("p1", "新会话") : base.getSession(id),
    });
    const oldSession = await api.getSession("s1");
    configureMockTransport(api);
    const store = useSessionStore.getState();
    const selecting = store.selectProject("p1");
    const created = await store.createSession("新会话");
    expect(created?.id).toBe("s-new");
    expect(useSessionStore.getState().activeSessionId).toBe("s-new");

    pendingList.resolve([oldSession]);
    await selecting;
    expect(useSessionStore.getState().activeSessionId).toBe("s-new");
    expect(useSessionStore.getState().sessions.map((item) => item.id)).toEqual(["s-new", "s1"]);
  });

  test("休眠会话历史加载完成后再恢复并发送，旧快照不能覆盖连接", async () => {
    const history = deferred<Awaited<ReturnType<RestApi["getSessionEntries"]>>>();
    const api = makeMockApi({ getSessionEntries: () => history.promise });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    const selecting = store.selectSession("s-cold");
    const sending = store.sendPrompt({ text: "继续分析" });
    await Promise.resolve();
    expect(api.openSession).not.toHaveBeenCalled();

    history.resolve({ entries: [], leafId: null });
    await selecting;
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    MockWebSocket.instances[0].emitOpen();
    await expect(sending).resolves.toBe(true);
    expect(useSessionStore.getState().connectionStatus).toBe("connected");
    expect(MockWebSocket.instances[0].sent.map((data) => JSON.parse(data)))
      .toEqual([{ type: "prompt", text: "继续分析" }]);
  });

  test.each([false, true])("扩展消息按落盘 ID 去重，先回放持久历史 %s", async (historyFirst) => {
    const api = makeMockApi();
    const initial = await api.getSessionEntries("s1");
    const firstNotice = {
      type: "custom_message", customType: "status", content: "就绪", display: true,
      id: "notice-1", parentId: "e1", timestamp: "2026-11-26T12:00:01Z",
    } satisfies SessionEntry;
    const secondNotice = { ...firstNotice, id: "notice-2", parentId: firstNotice.id };
    const getEntries = vi.fn<RestApi["getSessionEntries"]>(async () => ({
      entries: [firstNotice, secondNotice], leafId: secondNotice.id,
    })).mockResolvedValueOnce({
      entries: historyFirst ? [...initial.entries, firstNotice] : initial.entries,
      leafId: historyFirst ? firstNotice.id : initial.leafId,
    });
    configureMockTransport({ ...api, getSessionEntries: getEntries });
    await useSessionStore.getState().bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    const message = { role: "custom", customType: "status", content: "就绪", display: true, timestamp: 100 } as const;
    socket.emitMessage({ type: "event", seq: 10, payload: { type: "message_start", message } });
    socket.emitMessage({ type: "event", seq: 11, payload: { type: "message_end", message } });
    if (!historyFirst) {
      socket.emitMessage({ type: "history", seq: 11, entries: [firstNotice], leafId: firstNotice.id });
    }
    await vi.waitFor(() => expect(useChatStore.getState().items.filter((item) => item.kind === "notice")
      .map((item) => item.entryId)).toEqual(["notice-1", "notice-2"]));
    expect(getEntries).toHaveBeenLastCalledWith("s1", historyFirst ? "notice-1" : "e1");
  });

  test("扩展消息补齐合并并发事件，失败后重试且保留 WS 游标", async () => {
    const api = makeMockApi();
    const initial = await api.getSessionEntries("s1");
    const firstRead = deferred<Awaited<ReturnType<RestApi["getSessionEntries"]>>>();
    const notice = {
      type: "custom_message", id: "notice-1", parentId: "e1", timestamp: "2026-11-26T12:00:01Z",
      customType: "status", content: "就绪", display: true,
    } satisfies SessionEntry;
    const getEntries = vi.fn<RestApi["getSessionEntries"]>()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => firstRead.promise)
      .mockRejectedValueOnce(new ApiError(502, "暂时无法读取会话"))
      .mockResolvedValueOnce({ entries: [{ ...notice, id: "notice-2", parentId: "notice-1" }], leafId: "notice-2" });
    configureMockTransport({ ...api, getSessionEntries: getEntries });
    await useSessionStore.getState().bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();
    const message = { role: "custom", customType: "status", content: "就绪", display: true, timestamp: 100 } as const;
    for (const seq of [10, 11, 12]) {
      socket.emitMessage({ type: "event", seq, payload: { type: "message_end", message } });
    }
    expect(getEntries).toHaveBeenCalledTimes(2);
    firstRead.resolve({ entries: [notice], leafId: notice.id });
    await vi.waitFor(() => expect(getEntries).toHaveBeenCalledTimes(3));
    expect(getEntries).toHaveBeenLastCalledWith("s1", "notice-1");
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(useChatStore.getState().items.filter((item) => item.kind === "notice")
      .map((item) => item.entryId)).toEqual(["notice-1", "notice-2"]));
    expect(getEntries).toHaveBeenCalledTimes(4);
    expect(getEntries).toHaveBeenLastCalledWith("s1", "notice-1");
    expect(useSessionStore.getState()).toMatchObject({ lastEntryId: "e1", lastSeq: 12 });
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
    expect(useUiRequestStore.getState().activeModalId).toBeNull();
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

  test("支持重命名、归档切换、删除会话以及冷会话 /compact 自动唤醒压缩", async () => {
    const api = makeMockApi();
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();

    // 重命名
    expect(await store.renameSession("s1", "新标题")).toBe(true);
    expect(useSessionStore.getState().sessions.find((s) => s.id === "s1")?.name).toBe("新标题");

    // 归档当前活动会话自动切到下一个未归档会话 s-cold
    expect(await store.archiveSession("s1", true)).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe("s-cold");

    // 冷会话触发 compactSession 自动唤醒并发送 compact 命令
    const compacting = store.compactSession("保留关键结论");
    await vi.waitFor(() => expect(api.openSession).toHaveBeenCalledWith("s-cold"));
    MockWebSocket.instances.at(-1)!.emitOpen();
    await expect(compacting).resolves.toBe(true);
    expect(MockWebSocket.instances.at(-1)!.sent.map((d) => JSON.parse(d))).toContainEqual({
      type: "compact",
      customInstructions: "保留关键结论",
    });

    // 删除当前会话后清空列表中的该项
    expect(await store.deleteSession("s-cold")).toBe(true);
    expect(useSessionStore.getState().sessions.map((s) => s.id)).toEqual(["s1"]);
  });

  test("切换模型与思考强度同时持久化全局默认并同步当前会话，权限模式从历史恢复并发送 WS 命令", async () => {
    const setDefaultModel = vi.fn(async (provider: string, modelId: string) => ({ provider, modelId }));
    const setDefaultThinkingLevel = vi.fn(async (thinkingLevel: "high") => ({ thinkingLevel }));
    const api = makeMockApi({
      setDefaultModel,
      setDefaultThinkingLevel: setDefaultThinkingLevel as unknown as RestApi["setDefaultThinkingLevel"],
      getSessionEntries: vi.fn(async () => ({
        entries: [
          {
            type: "custom",
            customType: "rspi-permission",
            id: "perm-1",
            parentId: null,
            timestamp: "2026-11-26T12:00:00.000Z",
            data: { mode: "yolo" },
          } as SessionEntry,
        ],
        leafId: "perm-1",
      })),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();

    // 历史 rspi-permission 条目自动恢复到 sessionState.permissionMode
    expect(useSessionStore.getState().sessionState?.permissionMode).toBe("yolo");

    const ws = MockWebSocket.instances[0];
    ws.emitOpen();

    expect(await store.selectModel("h100", "qwen3-32b")).toBe(true);
    expect(setDefaultModel).toHaveBeenCalledWith("h100", "qwen3-32b");
    expect(ws.sent.map((d) => JSON.parse(d))).toContainEqual({
      type: "set_model",
      provider: "h100",
      modelId: "qwen3-32b",
    });

    expect(await store.setThinkingLevel("high")).toBe(true);
    expect(setDefaultThinkingLevel).toHaveBeenCalledWith("high");
    expect(ws.sent.map((d) => JSON.parse(d))).toContainEqual({
      type: "set_thinking_level",
      level: "high",
    });

    expect(await store.setPermissionMode("default")).toBe(true);
    expect(ws.sent.map((d) => JSON.parse(d))).toContainEqual({
      type: "set_permission_mode",
      mode: "default",
    });
    expect(useSessionStore.getState().sessionState?.permissionMode).toBe("default");
  });

  test.each(["model", "thinking", "both"] as const)("保存 %s 期间切换会话，不向新会话发送命令", async (setting) => {
    const saved = deferred<void>();
    const setDefaultModel = vi.fn(async (provider: string, modelId: string) => {
      await saved.promise;
      return { provider, modelId };
    });
    const setDefaultThinkingLevel = vi.fn<RestApi["setDefaultThinkingLevel"]>(async (thinkingLevel) => {
      await saved.promise;
      return { thinkingLevel };
    });
    configureMockTransport(makeMockApi({ setDefaultModel, setDefaultThinkingLevel }));
    const store = useSessionStore.getState();
    await store.bootstrap();
    const previousSocket = MockWebSocket.instances[0];
    previousSocket.emitOpen();

    const updating = setting === "thinking" ? store.setThinkingLevel("high")
      : setting === "model" ? store.selectModel("h100", "qwen3-32b")
        : store.selectModel("h100", "qwen3-32b", "high");
    if (setting === "thinking") expect(setDefaultThinkingLevel).toHaveBeenCalledWith("high");
    else if (setting === "model") expect(setDefaultModel).toHaveBeenCalledWith("h100", "qwen3-32b");

    await store.selectSession("s-cold");
    expect(await store.resumeSession()).toBe(true);
    const currentSocket = MockWebSocket.instances.at(-1)!;
    currentSocket.emitOpen();
    const currentState = useSessionStore.getState().sessionState;
    saved.resolve();

    expect(await updating).toBe(false);
    expect(previousSocket.sent).toEqual([]);
    expect(currentSocket.sent).toEqual([]);
    expect(useSessionStore.getState().sessionState).toBe(currentState);
    if (setting === "both") expect(setDefaultModel).toHaveBeenCalledWith("h100", "qwen3-32b", "high");
  });

  test("同时保存模型和思考强度时向当前会话发送一条命令", async () => {
    const setDefaultModel = vi.fn<RestApi["setDefaultModel"]>(async (provider, modelId, thinkingLevel) => ({
      provider, modelId, thinkingLevel,
    }));
    configureMockTransport(makeMockApi({ setDefaultModel }));
    const store = useSessionStore.getState();
    await store.bootstrap();
    const socket = MockWebSocket.instances[0];
    socket.emitOpen();

    expect(await store.selectModel("h100", "qwen3-32b", "high")).toBe(true);
    expect(setDefaultModel).toHaveBeenCalledExactlyOnceWith("h100", "qwen3-32b", "high");
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      { type: "set_model", provider: "h100", modelId: "qwen3-32b", thinkingLevel: "high" },
    ]);
  });

  test("多次新建对话仅停留在草稿态，首条消息发送时延迟创建会话并同步草稿权限模式", async () => {
    const base = makeMockApi();
    const api = makeMockApi({
      getSession: vi.fn(async (sid: string) =>
        sid === "s-new"
          ? {
              id: "s-new",
              projectId: "p1",
              updatedAt: "2026-11-26T12:05:00.000Z",
              state: { status: "reclaimed" as const, pendingUiCount: 0 },
            }
          : base.getSession(sid),
      ),
      getSessionEntries: vi.fn(async (sid: string) =>
        sid === "s-new" ? { entries: [], leafId: null } : base.getSessionEntries(sid),
      ),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();

    // 多次调用 startNewSession 不会创建空会话
    store.startNewSession();
    store.startNewSession();
    store.startNewSession();
    expect(api.createSession).not.toHaveBeenCalled();
    expect(useSessionStore.getState().activeSessionId).toBeNull();
    expect(useSessionStore.getState().draftFocusRevision).toBe(3);

    // 草稿态可设置权限模式，/compact 不触发建会话
    expect(await store.setPermissionMode("yolo")).toBe(true);
    expect(useSessionStore.getState().draftPermissionMode).toBe("yolo");
    expect(await store.compactSession()).toBe(false);
    expect(api.createSession).not.toHaveBeenCalled();

    // 发送首条消息时才延迟创建会话并下发权限与首条消息
    const sending = store.sendPrompt({ text: "统计水体面积" });
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(2));
    expect(useSessionStore.getState().draftSessionId).toBe("s-new");
    const draftSocket = MockWebSocket.instances[1];
    draftSocket.emitOpen();
    expect(await sending).toBe(true);

    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().activeSessionId).toBe("s-new");
    expect(draftSocket.sent.map((message) => JSON.parse(message))).toEqual([
      { type: "set_permission_mode", mode: "yolo" },
      { type: "prompt", text: "统计水体面积" },
    ]);
  });

  test("已归档对话保持只读，不建连接并拦截交互，取消归档后可恢复发送", async () => {
    const archivedSession: SessionListItem = {
      id: "s-arch",
      projectId: "p1",
      name: "已归档会话",
      archived: true,
      updatedAt: "2026-11-26T10:00:00.000Z",
      state: { status: "reclaimed", pendingUiCount: 0 },
    };
    const api = makeMockApi({
      listSessions: vi.fn(async () => [archivedSession]),
      getSession: vi.fn(async () => archivedSession),
      updateSession: vi.fn(async (_sid, patch) => ({
        ...archivedSession,
        archived: patch.archived ? true : undefined,
      })),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();

    // 项目仅有已归档会话时默认进入草稿态，不自动打开只读会话
    expect(useSessionStore.getState().activeSessionId).toBeNull();

    // 显式选择已归档会话：只读加载历史、不建立 WS、所有交互被拦截
    await store.selectSession("s-arch");
    expect(useSessionStore.getState().activeSessionId).toBe("s-arch");
    expect(useSessionStore.getState().connectionStatus).toBe("idle");
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(await store.resumeSession("s-arch")).toBe(false);
    expect(await store.sendPrompt({ text: "不应发送" })).toBe(false);
    expect(await store.compactSession()).toBe(false);
    expect(await store.setPermissionMode("yolo")).toBe(false);
    expect(api.openSession).not.toHaveBeenCalled();

    // 取消归档后即可恢复唤醒并发送消息
    expect(await store.archiveSession("s-arch", false)).toBe(true);
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    const sending = store.sendPrompt({ text: "继续分析" });
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    MockWebSocket.instances[0].emitOpen();
    expect(await sending).toBe(true);
    expect(api.openSession).toHaveBeenCalledWith("s-arch");
  });

  test("跨项目 selectProject 清空残留 slashCommands 与 draftSessionId", async () => {
    const p1 = { id: "p1", name: "p1", rootPath: "/tmp/p1" };
    const p2 = { id: "p2", name: "p2", rootPath: "/tmp/p2" };
    const api = makeMockApi({
      listProjects: vi.fn(async () => [p1, p2]),
      listSessions: vi.fn(async (pid: string) => (pid === "p1" ? [{
        id: "s1",
        projectId: "p1",
        name: "S1",
        updatedAt: "2026-11-26T12:00:00.000Z",
        state: { status: "reclaimed" as const, pendingUiCount: 0 },
      }] : [])),
    });
    configureMockTransport(api);

    await useSessionStore.getState().bootstrap();
    useSessionStore.setState({
      slashCommands: [{ name: "custom-cmd", description: "残留命令", source: "skill" }],
      draftSessionId: "s-draft",
    });

    await useSessionStore.getState().selectProject("p2");
    expect(useSessionStore.getState().activeProjectId).toBe("p2");
    expect(useSessionStore.getState().slashCommands).toEqual([]);
    expect(useSessionStore.getState().draftSessionId).toBeNull();
  });

  test("并发 createSession 复用单飞请求，原子绑定 draftPermissionMode，且无活动会话调用 startNewSession 仍递增 generation", async () => {
    const createGate = deferred<{
      id: string;
      projectId: string;
      name?: string;
      updatedAt: string;
      state: { status: "reclaimed"; pendingUiCount: number };
    }>();
    let createCalls = 0;
    const api = makeMockApi({
      listSessions: vi.fn(async () => []),
      createSession: vi.fn(async () => {
        createCalls += 1;
        return createGate.promise;
      }),
    });
    configureMockTransport(api);

    await useSessionStore.getState().bootstrap();
    expect(useSessionStore.getState().activeSessionId).toBeNull();

    // 无活动会话时启动在途 createSession，随后调用 startNewSession 应使旧 createSession 放弃切换
    const staleCreate = useSessionStore.getState().createSession();
    useSessionStore.getState().startNewSession();
    createGate.resolve({
      id: "s-stale",
      projectId: "p1",
      updatedAt: "2026-11-26T12:05:00.000Z",
      state: { status: "reclaimed", pendingUiCount: 0 },
    });
    await staleCreate;
    expect(useSessionStore.getState().activeSessionId).toBeNull();

    // 验证并发 sendPrompt 复用单飞 createSession 并携带 draftPermissionMode="yolo"
    const nextGate = deferred<{
      id: string;
      projectId: string;
      name?: string;
      updatedAt: string;
      state: { status: "reclaimed"; pendingUiCount: number };
    }>();
    (api.createSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      createCalls += 1;
      return nextGate.promise;
    });
    expect(await useSessionStore.getState().setPermissionMode("yolo")).toBe(true);
    expect(useSessionStore.getState().draftPermissionMode).toBe("yolo");

    const pA = useSessionStore.getState().sendPrompt({ text: "第一条" });
    const pB = useSessionStore.getState().sendPrompt({ text: "第二条" });
    expect(createCalls).toBe(2);
    nextGate.resolve({
      id: "s-created",
      projectId: "p1",
      updatedAt: "2026-11-26T12:06:00.000Z",
      state: { status: "reclaimed", pendingUiCount: 0 },
    });
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1));
    MockWebSocket.instances[0].emitOpen();
    expect(await pA).toBe(true);
    expect(await pB).toBe(true);
    const permFrames = MockWebSocket.instances[0].sent.filter((raw) =>
      raw.includes('"type":"set_permission_mode"'),
    );
    expect(permFrames).toHaveLength(1);
    expect(JSON.parse(permFrames[0])).toEqual({ type: "set_permission_mode", mode: "yolo" });
    expect(useSessionStore.getState().draftPermissionMode).toBe("default");
  });

  test("location.hash 含非法 percent-encoding 时 bootstrap 安全回退", async () => {
    window.location.hash = "#/projects/%E0%A4%A/sessions/%ZZ";
    try {
      const api = makeMockApi();
      configureMockTransport(api);

      await expect(useSessionStore.getState().bootstrap()).resolves.toBeUndefined();
      expect(useSessionStore.getState().activeProjectId).toBe("p1");
    } finally {
      window.location.hash = "";
    }
  });

  test("重连回放期间 reconcilePendingDialogs 保留活跃审批草稿，待计数对齐后仅清理已消失弹窗", async () => {
    const api = makeMockApi({
      getSession: vi.fn(async (sid) => ({
        id: sid,
        projectId: "p1",
        name: "S1",
        updatedAt: "2026-11-26T12:00:00.000Z",
        state: { status: "running" as const, pendingUiCount: 1 },
      })),
      openSession: vi.fn(async (sid) => ({
        id: sid,
        projectId: "p1",
        name: "S1",
        updatedAt: "2026-11-26T12:00:00.000Z",
        state: { status: "running" as const, pendingUiCount: 1 },
      })),
    });
    configureMockTransport(api);

    await useSessionStore.getState().bootstrap();
    await useSessionStore.getState().selectSession("s1");

    // 预置两个本地审批（含用户输入草稿）并模拟断线重连
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "d-keep",
      method: "input",
      title: "保留请求",
    });
    useUiRequestStore.getState().setDraftValue("d-keep", "保留草稿");
    useUiRequestStore.getState().openModal("d-keep");
    useUiRequestStore.getState().receiveRequest({
      type: "extension_ui_request",
      id: "d-stale",
      method: "confirm",
      title: "陈旧请求",
      message: "已由其他端处理",
    });

    const resumed = await useSessionStore.getState().resumeSession("s1");
    expect(resumed).toBe(true);
    const ws = MockWebSocket.instances.at(-1)!;
    ws.emitOpen();

    // 仅收到 session_state(pendingUiCount=1)，尚未收到 ui_request，此时不得提前清空草稿或弹窗
    ws.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1 } });
    expect(useUiRequestStore.getState().pendingDialogs.map((d) => d.id)).toEqual(["d-keep", "d-stale"]);
    expect(useUiRequestStore.getState().activeModalId).toBe("d-keep");
    expect(useUiRequestStore.getState().draftValues["d-keep"]).toBe("保留草稿");

    // 回放活跃请求 d-keep 后计数对齐 (1 >= 1)：d-stale 被回收，d-keep 弹窗及草稿完整保留
    ws.emitMessage({
      type: "ui_request",
      request: { type: "extension_ui_request", id: "d-keep", method: "input", title: "保留请求" },
    });
    expect(useUiRequestStore.getState().pendingDialogs.map((d) => d.id)).toEqual(["d-keep"]);
    expect(useUiRequestStore.getState().activeModalId).toBe("d-keep");
    expect(useUiRequestStore.getState().draftValues["d-keep"]).toBe("保留草稿");
  });
});

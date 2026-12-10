import type { Plan, Project, SessionEntry, SessionListItem, WsServerMessage } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, restApi, type RestApi } from "@/protocol/rest";
import { useChatStore } from "./chat-store.js";
import { usePlanStore } from "./plan-store.js";
import { configureSessionTransport, createNoticeHistorySync, useSessionStore } from "./session-store.js";
import { useUiRequestStore } from "./ui-request-store.js";
import { useWorkspaceStore } from "./workspace-store.js";

class MockWebSocket {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0; readonly sent: string[] = [];
  onopen: ((e: Event) => void) | null = null; onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null; onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) { MockWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close(code = 1000, reason = "") { if (this.readyState !== 3) { this.readyState = 3; this.onclose?.({ code, reason } as CloseEvent); } }
  emitOpen() { this.readyState = 1; this.onopen?.(new Event("open")); }
  emitMessage(frame: WsServerMessage) { this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); }
}

const deferred = <T,>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };
const emitApproval = (ws: MockWebSocket, id: string) => ws.emitMessage({ type: "ui_request", request: { type: "extension_ui_request", id, method: "confirm", title: id, message: id } });
const customEntry = (id: string, customType: string, data: unknown) => ({ type: "custom", id, parentId: null, timestamp: "2026-11-26T12:00:00Z", customType, data }) as unknown as SessionEntry;

function makeMockApi(overrides: Partial<RestApi> = {}): RestApi {
  const project: Project = { id: "p1", name: "demo", rootPath: "/tmp/demo" };
  const live: SessionListItem = { id: "s1", projectId: "p1", name: "运行中会话", updatedAt: "2026-11-26T12:00:00.000Z", state: { status: "running", pendingUiCount: 1 } };
  const cold: SessionListItem = { id: "s-cold", projectId: "p1", name: "已休眠会话", updatedAt: "2026-11-26T11:00:00.000Z", state: { status: "reclaimed", pendingUiCount: 0 } };
  return {
    ...restApi,
    listProjects: vi.fn(async () => [project]),
    registerProject: vi.fn(async (rootPath, name) => ({ id: "p2", name: name ?? "p2", rootPath })),
    removeProject: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => [live, cold]),
    createSession: vi.fn(async (projectId, name) => ({ id: "s-new", projectId, name, updatedAt: "2026-11-26T12:05:00.000Z", state: { status: "reclaimed" as const, pendingUiCount: 0 } })),
    getSession: vi.fn(async (sid) => (sid === "s1" ? live : cold)),
    openSession: vi.fn(async (sid) => ({ id: sid, projectId: "p1", name: "已恢复", updatedAt: "2026-11-26T12:05:00.000Z", state: { status: "idle" as const, pendingUiCount: 0 } })),
    closeSession: vi.fn(async () => undefined),
    updateSession: vi.fn(async (sid, patch) => ({ ...(sid === "s1" ? live : cold), ...patch })),
    deleteSession: vi.fn(async () => undefined),
    getSessionCommands: vi.fn(async () => ({ commands: [] })),
    getSessionEntries: vi.fn(async () => ({
      entries: [{ type: "message", id: "e1", parentId: null, timestamp: "2026-11-26T12:00:00.000Z", message: { role: "user", content: "检查目录", timestamp: 100 } } as SessionEntry],
      leafId: "e1",
    })),
    listTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => ({ taskId: "t1", goal: "g", status: "draft", plan: null, manifest: null })),
    getModelSettings: vi.fn(async () => ({ models: [], defaultModel: null })),
    getMcpSettings: vi.fn(async () => ({ servers: [{ name: "ers", enabled: true, state: "connected", tools: ["t1"] }], errorCount: 0 })),
    ...overrides,
  };
}

const configureMockTransport = (api: RestApi) =>
  configureSessionTransport({ api, WebSocketImpl: MockWebSocket as unknown as typeof WebSocket, wsBaseUrl: "ws://localhost:5173", sidebarRefreshMs: 0 });

describe("useSessionStore & event router", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    window.location.hash = "";
    window.localStorage.clear();
    useSessionStore.getState().dispose();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useWorkspaceStore.setState({ versions: Object.create(null), reconnectVersion: 0, fileReference: null });
  });
  afterEach(() => { useSessionStore.getState().dispose(); configureSessionTransport({}); vi.restoreAllMocks(); });

  test("授予信任后刷新项目及 MCP 并保留运行连接与审批；晚到全局/旧项目 MCP 不覆盖当前项目", async () => {
    const prev: Project = { id: "p1", name: "demo", rootPath: "/tmp/demo", needsTrust: true };
    const trusted = { ...prev, needsTrust: false, trusted: true };
    const child: Project = { id: "child", name: "child", rootPath: "/tmp/demo/child", trusted: true };
    const api = makeMockApi({ listProjects: vi.fn().mockResolvedValueOnce([prev]).mockResolvedValue([trusted, child]), setProjectTrust: vi.fn(async () => trusted) });
    configureMockTransport(api);
    await useSessionStore.getState().bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen(); emitApproval(ws, "keep");
    expect(await useSessionStore.getState().trustProject("p1", true)).toBe(true);
    expect(ws.readyState).toBe(MockWebSocket.OPEN);
    expect(api.openSession).not.toHaveBeenCalled();
    expect(useUiRequestStore.getState().pendingDialogs).toMatchObject([{ id: "keep" }]);
    await vi.waitFor(() => expect(useSessionStore.getState().projects).toEqual([trusted, child]));

    type Report = Awaited<ReturnType<RestApi["getMcpSettings"]>>;
    const global = deferred<Report>(), first = deferred<Report>(), second = deferred<Report>();
    useSessionStore.getState().dispose();
    configureMockTransport(makeMockApi({ getMcpSettings: (id?: string) => (id === "p1" ? first : id === "p2" ? second : global).promise, listSessions: async () => [] }));
    await useSessionStore.getState().bootstrap();
    await useSessionStore.getState().selectProject("p2");
    second.resolve({ servers: [{ name: "local", enabled: true, state: "connected", tools: [] }], errorCount: 0 });
    await vi.waitFor(() => expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 }));
    first.resolve({ servers: [], errorCount: 1 }); global.resolve({ servers: [], errorCount: 2 });
    await Promise.resolve();
    expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
  });

  test("REST 旧快照不覆盖活动连接新审批；重连仅保留重放审批并保留草稿直至计数对齐", async () => {
    const api = makeMockApi(), initial = await api.getSession("s1");
    const sync = deferred<SessionListItem>(), list = deferred<SessionListItem[]>();
    configureMockTransport({
      ...api,
      getSession: vi.fn(async () => sync.promise).mockResolvedValueOnce(initial),
      listSessions: vi.fn(async () => list.promise).mockResolvedValueOnce([initial]),
    });
    const store = useSessionStore.getState();
    await store.bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen(); window.dispatchEvent(new Event("online"));
    const refreshing = store.refreshSessions();
    emitApproval(ws, "new");
    ws.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1 } });
    sync.resolve({ ...initial, state: { status: "idle", pendingUiCount: 0 } });
    list.resolve([{ ...initial, state: { status: "reclaimed" } }, { ...initial, id: "another", state: { status: "idle", pendingUiCount: 2 } }]);
    await refreshing;
    expect(useUiRequestStore.getState().pendingDialogs.map((d) => d.id)).toEqual(["new"]);
    expect(useSessionStore.getState()).toMatchObject({
      connectionStatus: "connected", sessionState: { status: "running", pendingUiCount: 1 },
      sessions: [{ id: "s1", state: { status: "running", pendingUiCount: 1 } }, { id: "another", state: { status: "idle", pendingUiCount: 2 } }],
    });

    // 重连重放与 reconcilePendingDialogs 草稿保留
    useUiRequestStore.getState().resetSessionState();
    emitApproval(ws, "handled");
    ws.emitMessage({ type: "ui_request", request: { type: "extension_ui_request", id: "d-keep", method: "input", title: "保留" } });
    useUiRequestStore.getState().setDraftValue("d-keep", "保留草稿");
    useUiRequestStore.getState().openModal("d-keep");
    expect(store.respondUi({ type: "extension_ui_response", id: "handled", confirmed: true })).toBe(true);
    ws.close(1006);
    store.reconnect();
    const rws = MockWebSocket.instances[1];
    rws.emitOpen();
    rws.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1 } });
    expect(useUiRequestStore.getState().pendingDialogs.map((d) => d.id)).toEqual(["handled", "d-keep"]);
    expect(useUiRequestStore.getState().draftValues["d-keep"]).toBe("保留草稿");
    rws.emitMessage({ type: "ui_request", request: { type: "extension_ui_request", id: "d-keep", method: "input", title: "保留" } });
    expect(useUiRequestStore.getState()).toMatchObject({ pendingDialogs: [{ id: "d-keep" }], activeModalId: "d-keep", submittingIds: {}, draftValues: { "d-keep": "保留草稿" } });
  });

  test("任务/MCP 晚加载、rspi-asset 失效、切回旧会话与慢任务详情保留项目较新计划报告、切项目丢弃旧详情", async () => {
    const tasks = deferred<Awaited<ReturnType<RestApi["listTasks"]>>>(), mcp = deferred<Awaited<ReturnType<RestApi["getMcpSettings"]>>>();
    const api = makeMockApi({ listTasks: async () => tasks.promise, getMcpSettings: async () => mcp.promise });
    configureMockTransport(api);
    await useSessionStore.getState().bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({ type: "event", seq: 10, payload: { type: "entry_appended", entry: customEntry("e2", "rspi-asset", { assetId: "a1", kind: "raster", localPath: "outputs/live.tif" }) } });
    tasks.resolve([{ taskId: "t1", goal: "g", status: "draft" }]);
    mcp.resolve({ servers: [{ name: "demo", enabled: true, state: "connected", tools: [] }], errorCount: 0 });
    await vi.waitFor(() => {
      expect(api.getTask).toHaveBeenCalledWith("p1", "t1");
      expect(usePlanStore.getState().tasks.map((t) => t.taskId)).toEqual(["t1"]);
      expect(useWorkspaceStore.getState().versions["outputs/live.tif"]).toBeGreaterThan(0);
      expect(useSessionStore.getState().mcpSummary).toEqual({ online: 1, total: 1, errorCount: 0 });
    });

    // 切回旧会话与重放历史不回退项目较新版本，session_state 触发刷新
    useSessionStore.getState().dispose(); usePlanStore.getState().reset();
    const oldPlan: Plan = { taskId: "t1", goal: "勘查", status: "draft", steps: [], revisions: [], inputs: [] };
    const currentPlan: Plan = { ...oldPlan, status: "done" };
    const rep = (summary: string) => ({ taskId: "t1", path: "outputs/t1/report.md", summary });
    const history = [customEntry("p", "rspi-plan", oldPlan), customEntry("r", "rspi-report", rep("草稿"))];
    const detail = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    const api2 = makeMockApi({ listTasks: vi.fn(async () => [currentPlan]), getTask: vi.fn(async () => detail.promise), getSessionEntries: vi.fn(async (sid) => ({ entries: sid === "s1" ? history : [], leafId: null })) });
    configureMockTransport(api2);
    await useSessionStore.getState().bootstrap();
    detail.resolve({ ...currentPlan, plan: currentPlan, manifest: { report: rep("终稿") } });
    const check = () => { expect(usePlanStore.getState().plansByTaskId.t1.status).toBe("done"); expect(usePlanStore.getState().reportsByTaskId.t1.summary).toBe("终稿"); };
    await vi.waitFor(check);
    await useSessionStore.getState().selectSession("s-cold");
    await useSessionStore.getState().selectSession("s1");
    check();
    const ws2 = MockWebSocket.instances.at(-1)!;
    ws2.emitOpen();
    ws2.emitMessage({ type: "history", entries: history, seq: 42, leafId: null });
    ws2.emitMessage({ type: "event", replayed: true, seq: 43, payload: { type: "entry_appended", entry: history[0] } });
    check();
    vi.mocked(api2.getTask).mockResolvedValue({ ...currentPlan, plan: currentPlan, manifest: { report: rep("外部更新终稿") } });
    ws2.emitMessage({ type: "session_state", state: { status: "idle" } });
    await vi.waitFor(() => expect(usePlanStore.getState().reportsByTaskId.t1.summary).toBe("外部更新终稿"));

    // 慢详情不覆盖实时推送；切项目后丢弃旧项目详情
    useSessionStore.getState().dispose(); usePlanStore.getState().reset();
    const slow = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    const api3 = makeMockApi({ listTasks: async (pid) => (pid === "p1" ? [oldPlan] : []), getTask: vi.fn(async () => slow.promise) });
    configureMockTransport(api3);
    await useSessionStore.getState().bootstrap();
    await vi.waitFor(() => expect(api3.getTask).toHaveBeenCalledWith("p1", "t1"));
    const ws3 = MockWebSocket.instances.at(-1)!;
    ws3.emitOpen();
    ws3.emitMessage({ type: "event", seq: 11, payload: { type: "entry_appended", entry: customEntry("rp", "rspi-plan", currentPlan) } });
    ws3.emitMessage({ type: "event", seq: 12, payload: { type: "entry_appended", entry: customEntry("rr", "rspi-report", rep("在线报告")) } });
    slow.resolve({ ...oldPlan, plan: oldPlan, manifest: { report: rep("旧报告") } });
    await new Promise((r) => setTimeout(r, 0));
    expect(usePlanStore.getState().plansByTaskId.t1.status).toBe("done");
    expect(usePlanStore.getState().reportsByTaskId.t1.summary).toBe("在线报告");

    const oldTask = deferred<Awaited<ReturnType<RestApi["getTask"]>>>();
    configureMockTransport(makeMockApi({ listSessions: async () => [], listTasks: async (pid) => (pid === "p1" ? [{ taskId: "old", goal: "old", status: "draft" }] : []), getTask: vi.fn(async () => oldTask.promise) }));
    await useSessionStore.getState().selectProject("p1");
    await useSessionStore.getState().selectProject("p2");
    oldTask.resolve({ taskId: "old", goal: "late", status: "draft", plan: null, manifest: null });
    await Promise.resolve();
    expect(usePlanStore.getState().tasks).toEqual([]);
  });

  test("旧会话列表保留新建会话；冷会话先加载历史再唤醒发送；跨项目清空草稿与命令", async () => {
    const pendingList = deferred<SessionListItem[]>(), base = makeMockApi();
    const api = makeMockApi({ listSessions: async () => pendingList.promise, getSession: (id) => (id === "s-new" ? base.createSession("p1", "新会话") : base.getSession(id)) });
    const oldSession = await api.getSession("s1");
    configureMockTransport(api);
    const store = useSessionStore.getState();
    const selecting = store.selectProject("p1");
    const created = await store.createSession("新会话");
    expect(created?.id).toBe("s-new");
    pendingList.resolve([oldSession]);
    await selecting;
    expect(useSessionStore.getState().activeSessionId).toBe("s-new");
    expect(useSessionStore.getState().sessions.map((x) => x.id)).toEqual(["s-new", "s1"]);

    // 跨项目清空 slashCommands 与 draftSessionId
    useSessionStore.setState({ slashCommands: [{ name: "custom-cmd", description: "残留", source: "skill" }], draftSessionId: "s-draft" });
    configureMockTransport(makeMockApi({ listSessions: async () => [] }));
    await store.selectProject("p2");
    expect(useSessionStore.getState()).toMatchObject({ activeProjectId: "p2", slashCommands: [], draftSessionId: null });

    // 冷会话历史加载后再 openSession
    const history = deferred<Awaited<ReturnType<RestApi["getSessionEntries"]>>>();
    const coldApi = makeMockApi({ getSessionEntries: () => history.promise });
    configureMockTransport(coldApi);
    MockWebSocket.instances = [];
    const sel = store.selectSession("s-cold");
    const sending = store.sendPrompt({ text: "继续分析" });
    await Promise.resolve();
    expect(coldApi.openSession).not.toHaveBeenCalled();
    history.resolve({ entries: [], leafId: null });
    await sel;
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    MockWebSocket.instances[0].emitOpen();
    await expect(sending).resolves.toBe(true);
    expect(MockWebSocket.instances[0].sent.map((d) => JSON.parse(d))).toEqual([{ type: "prompt", text: "继续分析" }]);
  });

  test.each([false, true])("扩展消息按落盘 ID 去重，先回放持久历史 %s", async (historyFirst) => {
    const api = makeMockApi(), initial = await api.getSessionEntries("s1");
    const n1 = { type: "custom_message", customType: "status", content: "就绪", display: true, id: "notice-1", parentId: "e1", timestamp: "2026-11-26T12:00:01Z" } satisfies SessionEntry;
    const n2 = { ...n1, id: "notice-2", parentId: "notice-1" };
    const getEntries = vi.fn<RestApi["getSessionEntries"]>(async () => ({ entries: [n1, n2], leafId: "notice-2" }))
      .mockResolvedValueOnce({ entries: historyFirst ? [...initial.entries, n1] : initial.entries, leafId: historyFirst ? "notice-1" : initial.leafId });
    configureMockTransport({ ...api, getSessionEntries: getEntries });
    await useSessionStore.getState().bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();
    const message = { role: "custom", customType: "status", content: "就绪", display: true, timestamp: 100 } as const;
    ws.emitMessage({ type: "event", seq: 10, payload: { type: "message_start", message } });
    ws.emitMessage({ type: "event", seq: 11, payload: { type: "message_end", message } });
    if (!historyFirst) ws.emitMessage({ type: "history", seq: 11, entries: [n1], leafId: "notice-1" });
    await vi.waitFor(() => expect(useChatStore.getState().items.filter((i) => i.kind === "notice").map((i) => i.entryId)).toEqual(["notice-1", "notice-2"]));
    expect(getEntries).toHaveBeenLastCalledWith("s1", historyFirst ? "notice-1" : "e1");
  });

  test("扩展消息补齐并发合并/失败重试，且 createNoticeHistorySync 支持 404 全量兜底与 isCurrent 丢弃", async () => {
    const api = makeMockApi(), initial = await api.getSessionEntries("s1");
    const firstRead = deferred<Awaited<ReturnType<RestApi["getSessionEntries"]>>>();
    const n1 = { type: "custom_message", id: "notice-1", parentId: "e1", timestamp: "2026-11-26T12:00:01Z", customType: "status", content: "就绪", display: true } satisfies SessionEntry;
    const getEntries = vi.fn<RestApi["getSessionEntries"]>()
      .mockResolvedValueOnce(initial).mockImplementationOnce(() => firstRead.promise)
      .mockRejectedValueOnce(new ApiError(502, "暂时无法读取"))
      .mockResolvedValueOnce({ entries: [{ ...n1, id: "notice-2", parentId: "notice-1" }], leafId: "notice-2" });
    configureMockTransport({ ...api, getSessionEntries: getEntries });
    await useSessionStore.getState().bootstrap();
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();
    const msg = { role: "custom", customType: "status", content: "就绪", display: true, timestamp: 100 } as const;
    for (const seq of [10, 11, 12]) ws.emitMessage({ type: "event", seq, payload: { type: "message_end", message: msg } });
    expect(getEntries).toHaveBeenCalledTimes(2);
    firstRead.resolve({ entries: [n1], leafId: "notice-1" });
    await vi.waitFor(() => expect(getEntries).toHaveBeenCalledTimes(3));
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(useChatStore.getState().items.filter((i) => i.kind === "notice").map((i) => i.entryId)).toEqual(["notice-1", "notice-2"]));
    expect(useSessionStore.getState()).toMatchObject({ lastEntryId: "e1", lastSeq: 12 });

    // 独立单测 createNoticeHistorySync：seed / 404 全量回退 / 500 保留 dirty / isCurrent=false 丢弃
    const mergeSpy = vi.spyOn(useChatStore.getState(), "mergeCustomNotices");
    const getE = vi.fn()
      .mockRejectedValueOnce(new ApiError(404, "expired"))
      .mockResolvedValueOnce({ entries: [customEntry("e10", "rspi-notice", { text: "ok" })], leafId: null })
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockResolvedValueOnce({ entries: [customEntry("e11", "rspi-notice", { text: "retry" })], leafId: null });
    const sync = createNoticeHistorySync("s1", { getSessionEntries: getE } as unknown as RestApi, () => true);
    sync.seed("stale"); sync.seed("ignored");
    await sync.sync();
    expect(getE).not.toHaveBeenCalled();
    sync.request();
    await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledTimes(1));
    expect(getE).toHaveBeenNthCalledWith(1, "s1", "stale");
    expect(getE).toHaveBeenNthCalledWith(2, "s1");
    sync.request();
    await new Promise((r) => setTimeout(r, 0));
    await sync.sync();
    expect(getE).toHaveBeenNthCalledWith(4, "s1", "e10");

    let cur = true;
    const inflight = deferred<{ entries: SessionEntry[]; leafId: string | null }>();
    const sync2 = createNoticeHistorySync("s1", { getSessionEntries: vi.fn(() => inflight.promise) } as unknown as RestApi, () => cur);
    mergeSpy.mockClear();
    sync2.request();
    cur = false;
    inflight.resolve({ entries: [customEntry("e-old", "rspi-notice", { text: "old" })], leafId: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(mergeSpy).not.toHaveBeenCalled();
  });

  test("hash 恢复（含非法 percent-encoding 回退）、事件路由、ref 游标零通知、reclaimed/503/幽灵审批与 StrictMode 隔离", async () => {
    window.location.hash = "#/projects/%E0%A4%A/sessions/%ZZ";
    configureMockTransport(makeMockApi());
    await expect(useSessionStore.getState().bootstrap()).resolves.toBeUndefined();
    expect(useSessionStore.getState().activeProjectId).toBe("p1");

    useSessionStore.getState().dispose(); MockWebSocket.instances = [];
    window.location.hash = "#/projects/p1/sessions/s1";
    const api = makeMockApi();
    configureMockTransport(api);
    await useSessionStore.getState().bootstrap();
    expect(MockWebSocket.instances[0].url).toBe("ws://localhost:5173/ws/sessions/s1?lastSeq=0&lastEntryId=e1");
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();

    // 100 条连续事件更新 ref 游标，零次触发 useSessionStore 订阅通知
    let notifications = 0;
    const unsub = useSessionStore.subscribe(() => { notifications += 1; });
    for (let seq = 1; seq <= 100; seq++) ws.emitMessage({ type: "event", seq, payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } } as never });
    expect(notifications).toBe(0);
    expect(useSessionStore.getState().lastSeq).toBe(100);
    unsub();

    // 事件路由同步名称/资产/状态/错误通知 + 幽灵审批与 command_error 解锁
    emitApproval(ws, "ghost-1");
    ws.emitMessage({ type: "event", seq: 101, payload: { type: "session_info_changed", name: "洪水淹没核验" } });
    ws.emitMessage({ type: "event", seq: 102, payload: { type: "entry_appended", entry: customEntry("e-a1", "rspi-asset", { assetId: "a1", kind: "raster", localPath: "data/scene.tif" }) } });
    ws.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 1, model: { provider: "mock", modelId: "qwen3" } } });
    expect(useSessionStore.getState().sessions.find((x) => x.id === "s1")).toMatchObject({ name: "洪水淹没核验", state: { status: "running", pendingUiCount: 1 } });
    expect(useWorkspaceStore.getState().versions["data/scene.tif"]).toBeGreaterThan(0);

    useSessionStore.getState().respondUi({ type: "extension_ui_response", id: "ghost-1", confirmed: true });
    expect(useUiRequestStore.getState().submittingIds["ghost-1"]).toBe(true);
    ws.emitMessage({ type: "command_error", command: "ui_response", message: "答复失败" });
    expect(useUiRequestStore.getState().submittingIds["ghost-1"]).toBeUndefined();
    expect(useSessionStore.getState().lastError).toBe("答复失败");
    ws.emitMessage({ type: "session_state", state: { status: "idle", pendingUiCount: 0 } });
    expect(useUiRequestStore.getState().pendingDialogs).toEqual([]);

    // reclaimed 保持 dormant 且 reconnect 必须走 openSession 预检（503 保持 dormant）
    const open503 = vi.fn(async () => { throw new ApiError(503, "活动会话已达上限"); });
    configureMockTransport(makeMockApi({ openSession: open503 }));
    ws.emitMessage({ type: "session_state", state: { status: "reclaimed", pendingUiCount: 0 } });
    ws.close(1001, "Session reclaimed");
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    useSessionStore.getState().reconnect();
    await vi.waitFor(() => expect(open503).toHaveBeenCalledWith("s1"));
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");

    // StrictMode dispose 取消旧 bootstrap + 冷会话唤醒期间切换不串发
    const projGate = deferred<Project[]>(), openGate = deferred<SessionListItem>();
    const listProjects = vi.fn(() => projGate.promise), openSession = vi.fn(() => openGate.promise);
    configureMockTransport(makeMockApi({ listProjects, openSession }));
    useSessionStore.getState().dispose();
    const firstBoot = useSessionStore.getState().bootstrap();
    useSessionStore.getState().dispose();
    projGate.resolve([{ id: "p1", name: "stale", rootPath: "/tmp/stale" }]);
    await firstBoot;
    expect(useSessionStore.getState().projects).toEqual([]);

    listProjects.mockImplementation(async () => [{ id: "p1", name: "demo", rootPath: "/tmp/demo" }]);
    window.location.hash = "#/projects/p1/sessions/s-cold"; MockWebSocket.instances = [];
    await useSessionStore.getState().bootstrap();
    expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    const sending = useSessionStore.getState().sendPrompt({ text: "不应发到 s1" });
    await vi.waitFor(() => expect(openSession).toHaveBeenCalledWith("s-cold"));
    await useSessionStore.getState().selectSession("s1");
    MockWebSocket.instances[0].emitOpen();
    openGate.resolve({ id: "s-cold", projectId: "p1", name: "冷", updatedAt: "2026-11-26T12:05:00Z", state: { status: "idle", pendingUiCount: 0 } });
    await expect(sending).resolves.toBe(false);
    expect(MockWebSocket.instances[0].sent).toEqual([]);
  });

  test("重命名/归档/删除/冷会话压缩、模型/思考强度/权限同步（含切换会话防串发）", async () => {
    const setDefaultModel = vi.fn<RestApi["setDefaultModel"]>(async (provider, modelId, thinkingLevel) => ({ provider, modelId, thinkingLevel }));
    const setDefaultThinkingLevel = vi.fn<RestApi["setDefaultThinkingLevel"]>(async (thinkingLevel) => ({ thinkingLevel }));
    const api = makeMockApi({
      setDefaultModel, setDefaultThinkingLevel,
      getSessionEntries: vi.fn(async () => ({ entries: [customEntry("perm-1", "rspi-permission", { mode: "yolo" })], leafId: "perm-1" })),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();
    expect(useSessionStore.getState().sessionState?.permissionMode).toBe("yolo");
    const ws = MockWebSocket.instances[0];
    ws.emitOpen();

    expect(await store.selectModel("h100", "qwen3-32b")).toBe(true);
    expect(await store.setThinkingLevel("high")).toBe(true);
    expect(await store.selectModel("h100", "qwen3-32b", "high")).toBe(true);
    expect(await store.setPermissionMode("default")).toBe(true);
    expect(ws.sent.map((d) => JSON.parse(d))).toEqual([
      { type: "set_model", provider: "h100", modelId: "qwen3-32b" },
      { type: "set_thinking_level", level: "high" },
      { type: "set_model", provider: "h100", modelId: "qwen3-32b", thinkingLevel: "high" },
      { type: "set_permission_mode", mode: "default" },
    ]);

    expect(await store.renameSession("s1", "新标题")).toBe(true);
    expect(useSessionStore.getState().sessions.find((x) => x.id === "s1")?.name).toBe("新标题");
    expect(await store.archiveSession("s1", true)).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe("s-cold");

    const compacting = store.compactSession("保留关键结论");
    await vi.waitFor(() => expect(api.openSession).toHaveBeenCalledWith("s-cold"));
    MockWebSocket.instances.at(-1)!.emitOpen();
    await expect(compacting).resolves.toBe(true);
    expect(MockWebSocket.instances.at(-1)!.sent.map((d) => JSON.parse(d))).toContainEqual({ type: "compact", customInstructions: "保留关键结论" });
    expect(await store.deleteSession("s-cold")).toBe(true);
    expect(useSessionStore.getState().sessions.map((x) => x.id)).toEqual(["s1"]);
  });

  test.each(["model", "thinking", "both"] as const)("保存 %s 期间切换会话不向新会话串发命令", async (setting) => {
    const saved = deferred<void>();
    const setDefaultModel = vi.fn<RestApi["setDefaultModel"]>(async (p, m, t) => { await saved.promise; return { provider: p, modelId: m, thinkingLevel: t }; });
    const setDefaultThinkingLevel = vi.fn<RestApi["setDefaultThinkingLevel"]>(async (t) => { await saved.promise; return { thinkingLevel: t }; });
    configureMockTransport(makeMockApi({ setDefaultModel, setDefaultThinkingLevel }));
    const store = useSessionStore.getState();
    await store.bootstrap();
    const prevWs = MockWebSocket.instances[0];
    prevWs.emitOpen();

    const updating = setting === "thinking" ? store.setThinkingLevel("high") : setting === "model" ? store.selectModel("h100", "qwen3-32b") : store.selectModel("h100", "qwen3-32b", "high");
    await store.selectSession("s-cold");
    expect(await store.resumeSession()).toBe(true);
    const curWs = MockWebSocket.instances.at(-1)!;
    curWs.emitOpen();
    const curState = useSessionStore.getState().sessionState;
    saved.resolve();
    expect(await updating).toBe(false);
    expect([prevWs.sent, curWs.sent]).toEqual([[], []]);
    expect(useSessionStore.getState().sessionState).toBe(curState);
  });

  test("草稿态延迟建会话（同步权限/模型/思考强度）、单飞并发、建会话遇 503 立即失败不挂死、归档只读与恢复", async () => {
    const setDefaultModel = vi.fn<RestApi["setDefaultModel"]>(async (p, m, t) => ({ provider: p, modelId: m, thinkingLevel: t }));
    const setDefaultThinkingLevel = vi.fn<RestApi["setDefaultThinkingLevel"]>(async (t) => ({ thinkingLevel: t }));
    const base = makeMockApi({ setDefaultModel, setDefaultThinkingLevel });
    const api = makeMockApi({
      setDefaultModel, setDefaultThinkingLevel,
      getSession: vi.fn(async (sid) => (sid === "s-new" ? { id: "s-new", projectId: "p1", updatedAt: "2026-11-26T12:05:00Z", state: { status: "reclaimed" as const, pendingUiCount: 0 } } : base.getSession(sid))),
      getSessionEntries: vi.fn(async (sid) => (sid === "s-new" ? { entries: [], leafId: null } : base.getSessionEntries(sid))),
    });
    configureMockTransport(api);
    const store = useSessionStore.getState();
    await store.bootstrap();

    store.startNewSession(); store.startNewSession(); store.startNewSession();
    expect(api.createSession).not.toHaveBeenCalled();
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, draftFocusRevision: 3 });
    expect(await store.setPermissionMode("yolo")).toBe(true);
    expect(await store.selectModel("h100", "qwen3-32b")).toBe(true);
    expect(await store.setThinkingLevel("high")).toBe(true);
    expect(await store.compactSession()).toBe(false);
    expect(api.createSession).not.toHaveBeenCalled();

    const sending = store.sendPrompt({ text: "统计水体面积" });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(useSessionStore.getState().draftSessionId).toBe("s-new");
    MockWebSocket.instances[1].emitOpen();
    expect(await sending).toBe(true);
    expect(MockWebSocket.instances[1].sent.map((m) => JSON.parse(m))).toEqual([
      { type: "set_model", provider: "h100", modelId: "qwen3-32b" },
      { type: "set_thinking_level", level: "high" },
      { type: "set_permission_mode", mode: "yolo" },
      { type: "prompt", text: "统计水体面积" },
    ]);

    // 建会话期间 openSession 返回 503：sendPrompt 立即返回 false（不挂死 10 秒）
    useSessionStore.getState().dispose(); MockWebSocket.instances = [];
    configureMockTransport(makeMockApi({
      listSessions: async () => [],
      openSession: vi.fn(async () => { throw new ApiError(503, "活动会话已达上限"); }),
    }));
    await useSessionStore.getState().bootstrap();
    const t0 = Date.now();
    expect(await useSessionStore.getState().sendPrompt({ text: "池满首条消息" })).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(useSessionStore.getState()).toMatchObject({ connectionStatus: "dormant", lastError: "活动会话已达上限" });

    // 并发单飞 createSession + 无活动会话 startNewSession 递增 generation 放弃旧创建
    useSessionStore.getState().dispose(); MockWebSocket.instances = [];
    const g1 = deferred<SessionListItem>(), g2 = deferred<SessionListItem>();
    let calls = 0;
    const createMock = vi.fn(() => (++calls === 1 ? g1.promise : g2.promise));
    configureMockTransport(makeMockApi({ listSessions: async () => [], createSession: createMock }));
    await useSessionStore.getState().bootstrap();
    const staleCreate = useSessionStore.getState().createSession();
    useSessionStore.getState().startNewSession();
    g1.resolve({ id: "s-stale", projectId: "p1", updatedAt: "2026-11-26T12:05:00Z", state: { status: "reclaimed", pendingUiCount: 0 } });
    await staleCreate;
    expect(useSessionStore.getState().activeSessionId).toBeNull();

    await useSessionStore.getState().setPermissionMode("yolo");
    const pA = useSessionStore.getState().sendPrompt({ text: "第一条" });
    const pB = useSessionStore.getState().sendPrompt({ text: "第二条" });
    expect(calls).toBe(2);
    g2.resolve({ id: "s-created", projectId: "p1", updatedAt: "2026-11-26T12:06:00Z", state: { status: "reclaimed", pendingUiCount: 0 } });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    MockWebSocket.instances[0].emitOpen();
    expect(await Promise.all([pA, pB])).toEqual([true, true]);
    expect(MockWebSocket.instances[0].sent.filter((r) => r.includes("set_permission_mode"))).toHaveLength(1);
    expect(useSessionStore.getState().draftPermissionMode).toBe("default");

    // 已归档会话只读，取消归档后恢复发送
    useSessionStore.getState().dispose(); MockWebSocket.instances = [];
    const arch: SessionListItem = { id: "s-arch", projectId: "p1", name: "已归档", archived: true, updatedAt: "2026-11-26T10:00:00Z", state: { status: "reclaimed", pendingUiCount: 0 } };
    const archApi = makeMockApi({ listSessions: async () => [arch], getSession: async () => arch, updateSession: async (_id, patch) => ({ ...arch, archived: patch.archived ? true : undefined }) });
    configureMockTransport(archApi);
    await useSessionStore.getState().bootstrap();
    expect(useSessionStore.getState().activeSessionId).toBeNull();
    await useSessionStore.getState().selectSession("s-arch");
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: "s-arch", connectionStatus: "idle" });
    expect(await useSessionStore.getState().resumeSession("s-arch")).toBe(false);
    expect(await useSessionStore.getState().sendPrompt({ text: "不应发送" })).toBe(false);
    expect(await useSessionStore.getState().compactSession()).toBe(false);
    expect(await useSessionStore.getState().setPermissionMode("yolo")).toBe(false);
    expect(archApi.openSession).not.toHaveBeenCalled();

    expect(await useSessionStore.getState().archiveSession("s-arch", false)).toBe(true);
    const sendAfter = useSessionStore.getState().sendPrompt({ text: "继续" });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    MockWebSocket.instances[0].emitOpen();
    expect(await sendAfter).toBe(true);
    expect(archApi.openSession).toHaveBeenCalledWith("s-arch");
  });

  test("WS 断线重连按 lastSeq 增量续传保留流式前半段与 toolcall_delta；溢出 history 与 reclaimed 清理半成品", async () => {
    const rafCbs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { rafCbs.push(cb); return rafCbs.length; });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      const api = makeMockApi({ getSessionEntries: vi.fn(async () => ({ entries: [], leafId: null })) });
      configureMockTransport(api);
      await useSessionStore.getState().bootstrap();
      const ws1 = MockWebSocket.instances[0];
      ws1.emitOpen();

      // seq=1..5：前半段文本与 toolcall_delta（其中 delta 仍在 rAF 队列未提交）
      ws1.emitMessage({ type: "event", seq: 1, payload: { type: "message_start", message: { role: "assistant", content: [], timestamp: 200 } } as never });
      ws1.emitMessage({ type: "event", seq: 2, payload: { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } } as never });
      ws1.emitMessage({ type: "event", seq: 3, payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "前半段" } } as never });
      ws1.emitMessage({ type: "event", seq: 4, payload: { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "tc-1", toolName: "geo_inspect" } } as never });
      ws1.emitMessage({ type: "event", seq: 5, payload: { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"path":"in' } } as never });
      expect(useSessionStore.getState().lastSeq).toBe(5);

      // WS 瞬断进入 reconnecting：必须先 flushDeltas 落库，不得清空流式草稿
      ws1.close(1006);
      expect(useSessionStore.getState().connectionStatus).toBe("reconnecting");
      expect(useChatStore.getState().items).toMatchObject([{ kind: "assistant", isStreaming: true, blocks: [{ type: "text", text: "前半段" }, { type: "toolCall", toolCallId: "tc-1" }] }]);
      expect(useChatStore.getState().toolCalls["tc-1"]?.argsText).toBe('{"path":"in');

      // 携带 lastSeq=5 重连并接收增量 seq=6..7
      useSessionStore.getState().reconnect();
      const ws2 = MockWebSocket.instances[1];
      expect(ws2.url).toContain("lastSeq=5");
      ws2.emitOpen();
      ws2.emitMessage({ type: "event", seq: 6, replayed: true, payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后半段" } } as never });
      ws2.emitMessage({ type: "event", seq: 7, replayed: true, payload: { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: 'puts/a.tif"}' } } as never });
      useChatStore.getState().flushDeltas();
      expect(useChatStore.getState().items).toMatchObject([{ kind: "assistant", isStreaming: true, blocks: [{ type: "text", text: "前半段后半段" }, { type: "toolCall", toolCallId: "tc-1" }] }]);
      expect(useChatStore.getState().toolCalls["tc-1"]).toMatchObject({ argsText: '{"path":"inputs/a.tif"}', args: { path: "inputs/a.tif" } });

      // 溢出重建：首条 history 清空半成品并允许 tail 干净重放；同连接第二条游标推进 history([]) 不误删新草稿
      ws2.close(1006);
      useSessionStore.getState().reconnect();
      const ws3 = MockWebSocket.instances[2];
      ws3.emitOpen();
      ws3.emitMessage({ type: "history", seq: 10, entries: [], leafId: null });
      expect(useChatStore.getState().items).toEqual([]);
      expect(useChatStore.getState().toolCalls["tc-1"]).toBeUndefined();
      ws3.emitMessage({ type: "event", seq: 11, replayed: true, payload: { type: "message_start", message: { role: "assistant", content: [], timestamp: 300 } } as never });
      ws3.emitMessage({ type: "event", seq: 12, replayed: true, payload: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "重放文本" } } as never });
      ws3.emitMessage({ type: "event", seq: 13, replayed: true, payload: { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "tc-1", toolName: "geo_inspect" } } as never });
      ws3.emitMessage({ type: "event", seq: 14, replayed: true, payload: { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"ok":true}' } } as never });
      ws3.emitMessage({ type: "history", seq: 15, entries: [], leafId: null });
      useChatStore.getState().flushDeltas();
      expect(useChatStore.getState().items).toMatchObject([{ kind: "assistant", blocks: [{ type: "text", text: "重放文本" }, { type: "toolCall", toolCallId: "tc-1" }] }]);
      expect(useChatStore.getState().toolCalls["tc-1"]).toMatchObject({ argsText: '{"ok":true}', args: { ok: true } });

      // 终态 reclaimed 清理未落盘草稿
      ws3.emitMessage({ type: "session_state", state: { status: "reclaimed", pendingUiCount: 0 } });
      expect(useChatStore.getState().items).toEqual([]);
      expect(useSessionStore.getState().connectionStatus).toBe("dormant");
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  test("草稿模型/思考强度竞态：切会话/新建草稿作废在途 syncModelPref、切模型清旧 draftThinking、首条发送清 draftSessionId", async () => {
    const slowModel = deferred<void>();
    const setDefaultModel = vi.fn<RestApi["setDefaultModel"]>(async (p, m, t) => {
      if (m === "stale-model") await slowModel.promise;
      return { provider: p, modelId: m, thinkingLevel: t };
    });
    const setDefaultThinkingLevel = vi.fn<RestApi["setDefaultThinkingLevel"]>(async (t) => ({ thinkingLevel: t }));
    const base = makeMockApi({ setDefaultModel, setDefaultThinkingLevel });
    configureMockTransport(makeMockApi({
      setDefaultModel, setDefaultThinkingLevel,
      getSession: vi.fn(async (sid) => (sid === "s-new" ? { id: "s-new", projectId: "p1", updatedAt: "2026-11-26T12:05:00Z", state: { status: "reclaimed" as const, pendingUiCount: 0 } } : base.getSession(sid))),
      getSessionEntries: vi.fn(async (sid) => (sid === "s-new" ? { entries: [], leafId: null } : base.getSessionEntries(sid))),
    }));
    const store = useSessionStore.getState();
    await store.bootstrap();

    // 1. 草稿态发起慢 selectModel，在完成前切走会话，迟到响应不得污染草稿
    store.startNewSession();
    const stalePref = store.selectModel("h100", "stale-model");
    await store.selectSession("s-cold");
    slowModel.resolve();
    expect(await stalePref).toBe(false);

    // 2. 草稿态先设 thinking 再切模型 -> 清空旧 draftThinking；切到已有会话(非 autoResume)清空草稿项
    store.startNewSession();
    expect(await store.setThinkingLevel("high")).toBe(true);
    expect(await store.selectModel("h100", "fast-model")).toBe(true);
    await store.selectSession("s-cold");
    store.startNewSession();
    expect(await store.setThinkingLevel("high")).toBe(true);
    expect(await store.selectModel("h100", "fast-model")).toBe(true);

    const beforeWs = MockWebSocket.instances.length;
    const sending = store.sendPrompt({ text: "首条指令" });
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(beforeWs + 1));
    expect(useSessionStore.getState().draftSessionId).toBe("s-new");
    const ws = MockWebSocket.instances.at(-1)!;
    ws.emitOpen();
    expect(await sending).toBe(true);
    expect(useSessionStore.getState().draftSessionId).toBeNull();
    expect(ws.sent.map((m) => JSON.parse(m))).toEqual([
      { type: "set_model", provider: "h100", modelId: "fast-model" },
      { type: "prompt", text: "首条指令" },
    ]);
  });

  test("归档和已回收会话立即结算工具，活动会话等待 WebSocket 确认空闲或关闭", async () => {
    const hungEntry = {
      type: "message", id: "e-hung", parentId: null, timestamp: "2026-12-10T01:26:58.567Z",
      message: {
        role: "assistant", stopReason: "toolUse", timestamp: 1765330018567,
        content: [
          { type: "toolCall", id: "tc-v1", name: "geo_view", arguments: { asset: "a20" } },
          { type: "toolCall", id: "tc-s1", name: "geo_band_stats", arguments: { asset: "a20" } },
        ],
      },
    } as never;
    const cold: SessionListItem = { id: "s-reclaimed", projectId: "p1", name: "中断会话", updatedAt: "2026-12-10T01:26:58.776Z", state: { status: "reclaimed" } };
    const arch: SessionListItem = { id: "s-arch", projectId: "p1", name: "归档会话", archived: true, updatedAt: "2026-12-10T01:26:58.776Z", state: { status: "running", pendingUiCount: 0 } };
    const idleSess: SessionListItem = { id: "s-idle", projectId: "p1", name: "空闲会话", updatedAt: "2026-12-10T01:26:58.776Z", state: { status: "idle", pendingUiCount: 0 } };
    const liveSess: SessionListItem = { id: "s-live", projectId: "p1", name: "运行中会话", updatedAt: "2026-12-10T01:26:58.776Z", state: { status: "running", pendingUiCount: 0 } };
    const byId = new Map([cold, arch, idleSess, liveSess].map((s) => [s.id, s]));

    configureMockTransport(makeMockApi({
      listSessions: async () => [cold, arch, idleSess, liveSess],
      getSession: async (id) => byId.get(id)!,
      getSessionEntries: async () => ({ entries: [hungEntry], leafId: "e-hung" }),
    }));
    const store = useSessionStore.getState();

    await store.bootstrap();
    expect(useSessionStore.getState().activeSessionId).toBe("s-reclaimed");
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("interrupted");
    expect(useChatStore.getState().toolCalls["tc-s1"].status).toBe("interrupted");

    await store.selectSession("s-arch");
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("interrupted");

    await store.selectSession("s-idle");
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("running");
    const ws = MockWebSocket.instances.at(-1)!;
    ws.emitOpen();
    ws.emitMessage({ type: "session_state", state: { status: "running", pendingUiCount: 0 } });
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("running");
    ws.emitMessage({ type: "session_state", state: { status: "idle", pendingUiCount: 0 } });
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("interrupted");

    await store.selectSession("s-live");
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("running");
    expect(useChatStore.getState().toolCalls["tc-s1"].status).toBe("running");

    await store.closeSession("s-live");
    expect(useChatStore.getState().toolCalls["tc-v1"].status).toBe("interrupted");
    expect(useChatStore.getState().toolCalls["tc-s1"].status).toBe("interrupted");
  });
});

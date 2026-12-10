import type {
  PermissionMode, Project, RpcExtensionUIResponse, SessionListItem, SessionState, SlashCommandItem, ThinkingLevel,
} from "@rspi/protocol";
import { create } from "zustand";
import { dispatchServerMessage, extractPermissionMode, replayCustomEntries } from "@/protocol/event-router";
import { ApiError, restApi, type McpStatusResponse, type RestApi } from "@/protocol/rest";
import { SessionWsClient, type WsConnectionStatus } from "@/protocol/ws-client";
import { useChatStore } from "@/stores/chat-store";
import { useMapStore } from "@/stores/map-store";
import { loadTaskDetail, usePlanStore } from "@/stores/plan-store";
import { currentRevision } from "@/stores/project-revision";
import { isInteractiveUiRequest, useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

export interface McpSummary { online: number; total: number; errorCount: number; }
export interface SendPromptInput {
  text: string; files?: string[]; images?: Array<{ type: "image"; data: string; mimeType: string }>; mode?: "steer" | "followUp";
}
export interface SessionStoreState {
  projects: Project[]; activeProjectId: string | null; sessions: SessionListItem[]; activeSessionId: string | null;
  draftSessionId: string | null; connectionStatus: WsConnectionStatus; lastSeq: number | null; lastEntryId: string | null;
  sessionState: SessionState | null; slashCommands: SlashCommandItem[]; mcpSummary: McpSummary | null;
  lastError: string | null; authRequired: boolean; initializing: boolean; draftPermissionMode: PermissionMode; draftFocusRevision: number;
  bootstrap(): Promise<void>; registerProject(rootPath: string, name?: string): Promise<Project | null>;
  removeProject(projectId: string): Promise<void>; trustProject(projectId: string, trusted: boolean): Promise<boolean>;
  loadMcpStatus(projectId?: string): Promise<McpStatusResponse>;
  selectProject(projectId: string, preferredSessionId?: string | null, preloadedSessions?: Promise<SessionListItem[]>): Promise<void>;
  startNewSession(): void; createSession(name?: string): Promise<SessionListItem | null>;
  selectSession(sessionId: string, options?: { autoResume?: boolean }): Promise<void>; resumeSession(sessionId?: string): Promise<boolean>;
  closeSession(sessionId: string): Promise<void>; renameSession(sessionId: string, name: string): Promise<boolean>;
  archiveSession(sessionId: string, archived: boolean): Promise<boolean>; deleteSession(sessionId: string): Promise<boolean>;
  refreshSessions(): Promise<void>; reconnect(): void; sendPrompt(input: SendPromptInput): Promise<boolean>;
  abortRun(): boolean; respondUi(response: RpcExtensionUIResponse): boolean; compactSession(customInstructions?: string): Promise<boolean>;
  selectModel(provider: string, modelId: string, thinkingLevel?: ThinkingLevel): Promise<boolean>;
  setThinkingLevel(level: ThinkingLevel): Promise<boolean>; setPermissionMode(mode: PermissionMode): Promise<boolean>;
  clearError(): void; dispose(): void;
}

interface TransportConfig { api: RestApi; WebSocketImpl?: typeof WebSocket; wsBaseUrl?: string; sidebarRefreshMs: number; }
const SELECTION_KEY = "rspi.web.selection";
let transport: TransportConfig = { api: restApi, sidebarRefreshMs: 15_000 };
let activeClient: SessionWsClient | null = null, sidebarTimer: ReturnType<typeof setInterval> | null = null;
let bootGen = 0, projGen = 0, projReq = 0, mcpReq = 0, sessGen = 0, sessListReq = 0;
let noticeHistory: ReturnType<typeof createNoticeHistorySync> | null = null;
let sessionLoad: { ready: Promise<void>; finish: () => void } | null = null;
let connWaiters: Array<(ok: boolean) => void> = [];
let pendingCreate: { projectId: string; promise: Promise<SessionListItem | null> } | null = null;
let pendingResume: { project: number; selection: number; sessionId: string; promise: Promise<boolean> } | null = null;
let draftModel: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel } | null = null;
let draftThinking: ThinkingLevel | null = null;
const cursorRef: { lastSeq: number | null; lastEntryId: string | null } = { lastSeq: null, lastEntryId: null };

export function createNoticeHistorySync(sessionId: string, api: RestApi, isCurrent: () => boolean) {
  let cursor: string | undefined, dirty = false, syncing = false;
  async function sync(): Promise<void> {
    if (syncing || !dirty || !isCurrent()) return;
    syncing = true;
    try {
      while (dirty && isCurrent()) {
        dirty = false;
        let since = cursor, res;
        try { res = await api.getSessionEntries(sessionId, since); } catch (e) {
          if (!since || !(e instanceof ApiError) || e.status !== 404 || !isCurrent()) throw e;
          since = undefined; res = await api.getSessionEntries(sessionId);
        }
        if (!isCurrent()) return;
        useChatStore.getState().mergeCustomNotices(res.entries);
        cursor = res.entries.at(-1)?.id ?? since;
      }
    } catch { dirty = true; } finally { syncing = false; }
  }
  return { seed(id: string | null) { cursor ??= id ?? undefined; }, request() { dirty = true; void sync(); }, sync };
}

function setCursorRef(lastSeq: number | null | undefined, lastEntryId: string | null | undefined) {
  if (lastSeq !== undefined) cursorRef.lastSeq = lastSeq;
  if (lastEntryId !== undefined) cursorRef.lastEntryId = lastEntryId;
  const s = useSessionStore.getState() as { lastSeq: number | null; lastEntryId: string | null };
  s.lastSeq = cursorRef.lastSeq; s.lastEntryId = cursorRef.lastEntryId;
}

const isArchived = (sid: string | null | undefined): boolean => Boolean(sid && useSessionStore.getState().sessions.find((x) => x.id === sid)?.archived);
const patchItem = (list: SessionListItem[], sid: string, fn: (x: SessionListItem) => SessionListItem) => list.map((x) => (x.id === sid ? fn(x) : x));

export function configureSessionTransport(c: Partial<TransportConfig>): void {
  transport = { api: c.api ?? restApi, WebSocketImpl: c.WebSocketImpl, wsBaseUrl: c.wsBaseUrl, sidebarRefreshMs: c.sidebarRefreshMs ?? 15_000 };
}

function readSelection(): { projectId?: string; sessionId?: string } {
  if (typeof window === "undefined") return {};
  const m = /^#\/projects\/([^/]+)(?:\/sessions\/([^/?#]+))?/.exec(window.location.hash);
  if (m) { try { return { projectId: decodeURIComponent(m[1]), sessionId: m[2] ? decodeURIComponent(m[2]) : undefined }; } catch { /* ignore */ } }
  try { const raw = window.localStorage.getItem(SELECTION_KEY); return raw ? (JSON.parse(raw) as { projectId?: string; sessionId?: string }) : {}; } catch { return {}; }
}

function persistSelection(pid: string | null, sid: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (pid) {
      window.localStorage.setItem(SELECTION_KEY, JSON.stringify({ projectId: pid, sessionId: sid ?? undefined }));
      const next = sid ? `#/projects/${encodeURIComponent(pid)}/sessions/${encodeURIComponent(sid)}` : `#/projects/${encodeURIComponent(pid)}`;
      if (window.location.hash !== next) window.history.replaceState(null, "", next);
    } else {
      window.localStorage.removeItem(SELECTION_KEY);
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  } catch { /* ignore */ }
}

const flushWaiters = (ok: boolean) => { const list = connWaiters; connWaiters = []; for (const fn of list) fn(ok); };
const disconnectClient = () => { flushWaiters(false); const prev = activeClient; activeClient = null; prev?.close(); };
const cancelLoad = () => { sessionLoad?.finish(); sessionLoad = null; };
const stopTimer = () => { if (sidebarTimer !== null) { clearInterval(sidebarTimer); sidebarTimer = null; } };
const startTimer = () => {
  stopTimer();
  if (transport.sidebarRefreshMs <= 0) return;
  sidebarTimer = setInterval(() => {
    if ((typeof document === "undefined" || document.visibilityState !== "hidden") && useSessionStore.getState().activeProjectId) {
      void useSessionStore.getState().refreshSessions();
    }
  }, transport.sidebarRefreshMs);
};

function handleApiError(err: unknown, fallback: string): void {
  const isApi = err instanceof ApiError, msg = isApi ? err.message : err instanceof Error ? err.message : fallback;
  if (isApi && err.status === 401) { useSessionStore.setState({ authRequired: true, lastError: msg }); return; }
  useSessionStore.setState({ lastError: msg });
  useUiRequestStore.getState().pushNotification(msg, isApi && err.status === 503 ? "warning" : "error");
}

async function runApi<T>(fallbackMsg: string, fallbackVal: T, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { handleApiError(e, fallbackMsg); return fallbackVal; }
}

async function refreshProjects(): Promise<Project[]> {
  const req = ++projReq, projects = await transport.api.listProjects();
  if (req === projReq) useSessionStore.setState({ projects });
  return projects;
}

function refreshTrustResources(): void {
  const { activeProjectId, loadMcpStatus } = useSessionStore.getState();
  useWorkspaceStore.getState().invalidate(["settings/project-trust"], false);
  useSessionStore.setState({ mcpSummary: null });
  void loadMcpStatus(activeProjectId ?? undefined).catch(() => {});
  void refreshProjects().catch(() => {});
}

async function hydrateProjectResources(pid: string, token: number, replayed: string[] = []): Promise<void> {
  const ok = () => token === projGen, atReq = currentRevision(), ids = new Set(replayed);
  const cur = usePlanStore.getState().activeTaskId;
  if (cur) ids.add(cur);
  const details = [...ids].map((id) => loadTaskDetail(transport.api, pid, id, ok));
  const tasks = transport.api.listTasks(pid).then(async (rows) => {
    if (!ok()) return;
    usePlanStore.getState().hydrateTasks(rows, atReq);
    const sel = usePlanStore.getState().activeTaskId;
    if (sel && !ids.has(sel)) await loadTaskDetail(transport.api, pid, sel, ok);
  });
  await Promise.allSettled([tasks, ...details]);
}

const EMPTY_SESSION = {
  activeSessionId: null, draftSessionId: null, sessionState: null, slashCommands: [] as SlashCommandItem[],
  connectionStatus: "idle" as WsConnectionStatus, lastSeq: null, lastEntryId: null, draftPermissionMode: "default" as PermissionMode,
};

function resetActiveSession(clearProject = false) {
  if (clearProject) { projGen += 1; pendingCreate = null; }
  sessGen += 1; pendingResume = null; draftModel = null; draftThinking = null;
  cancelLoad(); noticeHistory = null; disconnectClient(); setCursorRef(null, null);
  useChatStore.getState().reset(); useUiRequestStore.getState().resetSessionState();
  if (clearProject) { usePlanStore.getState().reset(); useMapStore.getState().reset(); useWorkspaceStore.setState({ versions: Object.create(null), fileReference: null }); }
}

const setPermission = (sid: string, mode: PermissionMode, clearDraft = false): void =>
  useSessionStore.setState((s) => ({
    ...(clearDraft ? { draftPermissionMode: "default" as PermissionMode } : {}),
    sessionState: s.activeSessionId === sid && s.sessionState ? { ...s.sessionState, permissionMode: mode } : s.sessionState,
    sessions: patchItem(s.sessions, sid, (x) => ({ ...x, state: { ...x.state, permissionMode: mode } })),
  }));

function connectSessionWebSocket(sessionId: string): void {
  disconnectClient();
  let connGen = 0, hasConnected = false, refreshAfterReplay = false, syncedDialogs = false, expectedPendingUi: number | null = null, historyCleared = false;
  const replayedTasks = new Set<string>(), replayedDialogIds = new Set<string>();
  const maybeReconcile = () => {
    if (expectedPendingUi !== null && replayedDialogIds.size >= expectedPendingUi) {
      syncedDialogs = true; useUiRequestStore.getState().reconcilePendingDialogs(replayedDialogIds);
    }
  };

  const client = new SessionWsClient({
    sessionId, baseUrl: transport.wsBaseUrl, WebSocketImpl: transport.WebSocketImpl,
    getCursor: () => ({ ...(cursorRef.lastSeq !== null ? { lastSeq: cursorRef.lastSeq } : {}), ...(cursorRef.lastEntryId ? { lastEntryId: cursorRef.lastEntryId } : {}) }),
    onStatusChange(status) {
      if (activeClient !== client) return;
      connGen += 1;
      if (status === "reconnecting" || status === "closed") { useUiRequestStore.getState().clearSubmitting(); useChatStore.getState().flushDeltas(); }
      const eff: WsConnectionStatus = status === "closed" && useSessionStore.getState().sessionState?.status === "reclaimed" ? "dormant" : status;
      if (eff === "dormant") useChatStore.getState().clearStreamingDraft();
      useSessionStore.setState({ connectionStatus: eff });
      if (eff === "connected") {
        syncedDialogs = false; expectedPendingUi = null; replayedDialogIds.clear(); historyCleared = false;
        refreshAfterReplay = hasConnected; hasConnected = true; replayedTasks.clear();
        useWorkspaceStore.setState((s) => ({ reconnectVersion: s.reconnectVersion + 1 }));
        flushWaiters(true); void noticeHistory?.sync();
        const cmdToken = sessGen;
        void transport.api.getSessionCommands?.(sessionId)?.then(({ commands }) => {
          if (cmdToken === sessGen && useSessionStore.getState().activeSessionId === sessionId) useSessionStore.setState({ slashCommands: commands });
        }).catch(() => {});
      } else if (eff === "closed" || eff === "dormant") flushWaiters(false);
    },
    onMessage(frame) {
      if (activeClient !== client) return;
      dispatchServerMessage(sessionId, frame, {
        batched: true, onProjectTrustChange: refreshTrustResources,
        onCursor: ({ lastSeq, lastEntryId }) => setCursorRef(lastSeq, lastEntryId),
        onHistory: () => { if (!historyCleared) { historyCleared = true; useChatStore.getState().clearStreamingDraft(); } },
        onLedgerReplay: (tid) => { refreshAfterReplay = true; if (tid) replayedTasks.add(tid); },
        onSessionState(sid, nextState) {
          const pid = useSessionStore.getState().activeProjectId;
          if (refreshAfterReplay && pid) { refreshAfterReplay = false; void hydrateProjectResources(pid, projGen, [...replayedTasks]); replayedTasks.clear(); }
          const isCur = useSessionStore.getState().activeSessionId === sid;
          useSessionStore.setState((s) => ({
            sessionState: s.activeSessionId === sid ? nextState : s.sessionState,
            sessions: patchItem(s.sessions, sid, (x) => ({ ...x, state: nextState })),
            ...(nextState.status === "reclaimed" && s.activeSessionId === sid ? { connectionStatus: "dormant" as WsConnectionStatus } : {}),
          }));
          if (nextState.status === "reclaimed" && isCur) { useChatStore.getState().clearStreamingDraft(); disconnectClient(); useSessionStore.setState({ connectionStatus: "dormant" }); }
        },
        onSessionRenamed: (sid, name) => useSessionStore.setState((s) => ({ sessions: patchItem(s.sessions, sid, (x) => ({ ...x, name })) })),
        onPermissionMode: (sid, mode) => setPermission(sid, mode),
        onCommandError: (lastError) => useSessionStore.setState({ lastError }),
        onRefreshSessions: () => void useSessionStore.getState().refreshSessions(),
        onCustomMessageEnd: () => noticeHistory?.request(),
      });
      if (!syncedDialogs) {
        if (frame.type === "ui_request" && isInteractiveUiRequest(frame.request)) { replayedDialogIds.add(frame.request.id); maybeReconcile(); }
        else if (frame.type === "ui_resolved") replayedDialogIds.delete(frame.id);
        else if (frame.type === "session_state") {
          if (frame.state.status === "reclaimed" || frame.state.pendingUiCount === 0) syncedDialogs = true;
          else if (typeof frame.state.pendingUiCount === "number") { expectedPendingUi = frame.state.pendingUiCount; maybeReconcile(); }
        }
      }
    },
    async onSync() {
      if (activeClient !== client) return;
      void noticeHistory?.sync();
      if (!client.isDisconnected()) return;
      const gen = connGen;
      try {
        const latest = await transport.api.getSession(sessionId);
        if (activeClient !== client || gen !== connGen || !client.isDisconnected() || latest.state.status !== "reclaimed") return;
        useSessionStore.setState((s) => ({ sessionState: s.activeSessionId === sessionId ? latest.state : s.sessionState, sessions: patchItem(s.sessions, sessionId, () => latest) }));
        useUiRequestStore.getState().clearPendingDialogs(); useChatStore.getState().clearStreamingDraft(); useChatStore.getState().settleToolCalls(); disconnectClient(); useSessionStore.setState({ connectionStatus: "dormant" });
      } catch { /* ignore */ }
    },
  });
  activeClient = client;
  client.connect();
}

function waitForConnected(timeoutMs = 10_000): Promise<boolean> {
  if (useSessionStore.getState().connectionStatus === "connected" && activeClient) return Promise.resolve(true);
  if (!activeClient) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(t); connWaiters = connWaiters.filter((fn) => fn !== done); resolve(ok); } };
    const t = setTimeout(() => done(false), timeoutMs);
    connWaiters.push(done);
  });
}

async function withConnectedClient(sid: string, selection: number, errMsg: string | null, fn: (c: SessionWsClient) => boolean): Promise<boolean> {
  if (sessionLoad) { await sessionLoad.ready; if (selection !== sessGen || isArchived(sid)) return false; }
  const st = useSessionStore.getState();
  if (!activeClient || st.connectionStatus === "dormant" || st.connectionStatus === "closed" || st.sessionState?.status === "reclaimed") {
    if (!(await st.resumeSession(sid)) || selection !== sessGen) return false;
  }
  if (!(await waitForConnected()) || !activeClient || selection !== sessGen || isArchived(sid)) {
    if (errMsg && selection === sessGen && !isArchived(sid)) { useSessionStore.setState({ lastError: errMsg }); useUiRequestStore.getState().pushNotification(errMsg, "warning"); }
    return false;
  }
  return fn(activeClient);
}

async function leaveActiveSession(next: SessionListItem | null) {
  if (next) { await useSessionStore.getState().selectSession(next.id); return; }
  resetActiveSession(false); useSessionStore.setState(EMPTY_SESSION); persistSelection(useSessionStore.getState().activeProjectId, null);
}

async function syncModelPref(
  saveRest: () => Promise<unknown>, fallback: string, onDraft: () => void,
  sendWs: (c: SessionWsClient) => boolean, patchState: Partial<SessionState>,
): Promise<boolean> {
  const sid = useSessionStore.getState().activeSessionId, selection = sessGen;
  const saved = await runApi(fallback, false, async () => { await saveRest(); useWorkspaceStore.getState().invalidate(["settings/models"], false); return true; });
  if (!saved) return false;
  if (selection !== sessGen) return false;
  if (!sid) { onDraft(); return true; }
  if (isArchived(sid)) return true;
  return withConnectedClient(sid, selection, null, (c) => {
    const sent = sendWs(c);
    if (sent) useSessionStore.setState((s) => ({ sessionState: s.sessionState && { ...s.sessionState, ...patchState } }));
    return sent;
  });
}

export const useSessionStore = create<SessionStoreState>((set, get) => ({
  projects: [], activeProjectId: null, sessions: [], ...EMPTY_SESSION,
  mcpSummary: null, lastError: null, authRequired: false, initializing: false, draftFocusRevision: 0,

  async bootstrap() {
    const token = ++bootGen, initProj = projGen, stored = readSelection();
    set({ initializing: true, lastError: null, authRequired: false });
    const specSessions = stored.projectId ? transport.api.listSessions(stored.projectId).catch(() => null) : null;
    try {
      const projects = await refreshProjects();
      if (token !== bootGen) return;
      set({ authRequired: false });
      if (initProj !== projGen) return;
      const chosen = projects.find((p) => p.id === stored.projectId) ?? projects[0] ?? null;
      if (chosen) {
        const preloaded = specSessions && chosen.id === stored.projectId ? specSessions.then((rows) => rows ?? transport.api.listSessions(chosen.id)) : undefined;
        await get().selectProject(chosen.id, stored.sessionId ?? null, preloaded);
        if (token === bootGen && get().activeProjectId !== null) startTimer();
      } else { persistSelection(null, null); void get().loadMcpStatus().catch(() => {}); }
    } catch (e) { if (token === bootGen) handleApiError(e, "初始化项目列表失败"); }
    finally { if (token === bootGen) set({ initializing: false }); }
  },

  registerProject: (rootPath, name) => runApi("登记项目失败", null, async () => {
    const created = await transport.api.registerProject(rootPath, name);
    await refreshProjects(); set({ lastError: null });
    await get().selectProject(created.id, null); startTimer();
    return created;
  }),

  removeProject: (projectId) => runApi("移除项目失败", undefined, async () => {
    await transport.api.removeProject(projectId);
    const projects = await refreshProjects(), wasActive = get().activeProjectId === projectId;
    set({ lastError: null });
    if (!wasActive) return;
    resetActiveSession(true);
    if (projects[0]) await get().selectProject(projects[0].id, null);
    else { stopTimer(); set({ activeProjectId: null, sessions: [], mcpSummary: null, ...EMPTY_SESSION }); persistSelection(null, null); void get().loadMcpStatus().catch(() => {}); }
  }),

  trustProject: (projectId, trusted) => {
    const gen = bootGen;
    return runApi("更新项目信任状态失败", false, async () => {
      const updated = await transport.api.setProjectTrust(projectId, trusted);
      if (gen !== bootGen) return true;
      set((s) => ({ projects: s.projects.map((x) => (x.id === projectId ? updated : x)), lastError: null }));
      refreshTrustResources();
      useUiRequestStore.getState().pushNotification(updated.trusted ? "已信任该项目，新对话将启用项目配置" : "已取消项目信任", "info");
      return true;
    });
  },

  async loadMcpStatus(projectId) {
    const gen = projGen, selected = (get().activeProjectId ?? undefined) === projectId, req = selected ? ++mcpReq : 0;
    const report = await transport.api.getMcpSettings(projectId);
    if (selected && gen === projGen && req === mcpReq) {
      set({ mcpSummary: { online: report.servers.filter((s) => s.enabled && s.state === "connected").length, total: report.servers.length, errorCount: report.errorCount } });
    }
    return report;
  },

  async selectProject(projectId, preferredSessionId = null, preloadedSessions) {
    resetActiveSession(true);
    const token = projGen, selection = sessGen;
    set({ activeProjectId: projectId, sessions: [], mcpSummary: null, lastError: null, ...EMPTY_SESSION });
    void get().loadMcpStatus(projectId).catch(() => {});
    try {
      const sessions = await (preloadedSessions ?? transport.api.listSessions(projectId));
      if (token !== projGen) return;
      if (selection !== sessGen) { set((s) => ({ sessions: [...s.sessions, ...sessions.filter((x) => !s.sessions.some((c) => c.id === x.id))] })); return; }
      set({ sessions });
      const chosen = sessions.find((x) => x.id === preferredSessionId) ?? sessions.find((x) => !x.archived) ?? null;
      if (chosen) await get().selectSession(chosen.id);
      else { void hydrateProjectResources(projectId, token); persistSelection(projectId, null); }
    } catch (e) { if (token === projGen) handleApiError(e, "加载项目会话失败"); }
  },

  startNewSession() {
    const pid = get().activeProjectId;
    if (!pid) return;
    pendingCreate = null;
    if (get().activeSessionId === null) {
      sessGen += 1; pendingResume = null; draftModel = null; draftThinking = null;
      set((s) => ({ draftSessionId: null, lastError: null, draftFocusRevision: s.draftFocusRevision + 1 }));
      return;
    }
    resetActiveSession(false);
    set((s) => ({ ...EMPTY_SESSION, lastError: null, draftFocusRevision: s.draftFocusRevision + 1 }));
    persistSelection(pid, null);
  },

  async createSession(name) {
    const pid = get().activeProjectId;
    if (!pid) return null;
    if (!name && pendingCreate?.projectId === pid) return pendingCreate.promise;
    const project = projGen, selection = sessGen;
    const task = runApi<SessionListItem | null>("创建会话失败", null, async () => {
      const created = await transport.api.createSession(pid, name);
      if (project !== projGen || get().activeProjectId !== pid) return created;
      set((s) => ({ sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)], lastError: null }));
      if (selection !== sessGen) return created;
      await get().selectSession(created.id, { autoResume: true });
      if (get().activeSessionId === created.id && !(await get().resumeSession(created.id))) flushWaiters(false);
      return created;
    });
    if (!name) pendingCreate = { projectId: pid, promise: task };
    try { return await task; } finally { if (pendingCreate?.promise === task) pendingCreate = null; }
  },

  async selectSession(sessionId, options) {
    const autoResume = options?.autoResume === true, token = ++sessGen;
    pendingResume = null; if (!autoResume) { draftModel = null; draftThinking = null; } cancelLoad();
    let finish!: () => void;
    const load = { ready: new Promise<void>((r) => { finish = r; }), finish };
    sessionLoad = load;
    const noticeSync = createNoticeHistorySync(sessionId, transport.api, () => token === sessGen);
    noticeHistory = noticeSync;
    disconnectClient(); setCursorRef(null, null);
    useChatStore.getState().reset(); useUiRequestStore.getState().resetSessionState();

    const pid = get().activeProjectId, summary = get().sessions.find((x) => x.id === sessionId) ?? null;
    set({
      activeSessionId: sessionId, draftSessionId: autoResume && get().activeSessionId === null ? sessionId : null,
      sessionState: summary?.state ?? null, slashCommands: [], connectionStatus: autoResume ? "connecting" : "idle",
      lastSeq: null, lastEntryId: null, lastError: null,
    });
    persistSelection(pid, sessionId);
    if (pid) void hydrateProjectResources(pid, projGen);

    try {
      const [entriesRes, fresh] = await Promise.all([transport.api.getSessionEntries(sessionId), transport.api.getSession(sessionId).catch(() => summary)]);
      if (token !== sessGen) return;
      useChatStore.getState().hydrateEntries(entriesRes.entries, entriesRes.leafId);
      replayCustomEntries(entriesRes.entries);
      const lastEntryId = entriesRes.entries.at(-1)?.id ?? null;
      noticeSync.seed(lastEntryId); setCursorRef(lastEntryId ? 0 : null, lastEntryId);
      const base = fresh?.state ?? summary?.state ?? { status: "reclaimed" as const };
      const resolvedState: SessionState = { ...base, permissionMode: base.permissionMode ?? extractPermissionMode(entriesRes.entries) ?? "default" };
      const archived = Boolean(fresh?.archived ?? summary?.archived);
      if (archived || resolvedState.status === "reclaimed") {
        useChatStore.getState().settleToolCalls();
      }
      set((s) => ({ lastEntryId, lastSeq: lastEntryId ? 0 : null, sessionState: resolvedState, sessions: fresh ? patchItem(s.sessions, sessionId, () => fresh) : s.sessions }));
      if (archived) { set({ connectionStatus: "idle" }); return; }
      if (resolvedState.status === "reclaimed") { set({ connectionStatus: autoResume ? "connecting" : "dormant" }); return; }
      connectSessionWebSocket(sessionId);
    } catch (e) { if (token === sessGen) handleApiError(e, "加载会话历史失败"); }
    finally { load.finish(); if (sessionLoad === load) sessionLoad = null; }
  },

  async resumeSession(sessionId) {
    const sid = sessionId ?? get().activeSessionId;
    if (!sid || isArchived(sid)) return false;
    const project = projGen, selection = sessGen;
    if (pendingResume && pendingResume.project === project && pendingResume.selection === selection && pendingResume.sessionId === sid) return pendingResume.promise;
    const wasActive = get().activeSessionId === sid;
    const task = (async (): Promise<boolean> => {
      if (wasActive && sessionLoad) { await sessionLoad.ready; if (selection !== sessGen) return false; }
      try {
        const opened = await transport.api.openSession(sid);
        if (project !== projGen) return false;
        const isCur = wasActive && selection === sessGen && get().activeSessionId === sid;
        set((s) => ({ lastError: null, sessionState: isCur ? opened.state : s.sessionState, sessions: s.sessions.map((x) => (x.id === sid && (isCur || s.activeSessionId !== sid) ? opened : x)) }));
        if (isCur) connectSessionWebSocket(sid);
        return true;
      } catch (e) {
        if (project === projGen && selection === sessGen) handleApiError(e, "恢复会话失败");
        if (selection === sessGen && get().activeSessionId === sid && !activeClient) { set({ connectionStatus: "dormant" }); flushWaiters(false); }
        return false;
      }
    })();
    pendingResume = { project, selection, sessionId: sid, promise: task };
    try { return await task; } finally { if (pendingResume?.promise === task) pendingResume = null; }
  },

  closeSession: (sid) => runApi("未能关闭对话，请重试", undefined, async () => {
    await transport.api.closeSession(sid);
    if (get().activeSessionId === sid) { disconnectClient(); useChatStore.getState().clearStreamingDraft(); useChatStore.getState().settleToolCalls(); useUiRequestStore.getState().resetSessionState(); set({ connectionStatus: "dormant", sessionState: { status: "reclaimed", pendingUiCount: 0 } }); }
    set((s) => ({ sessions: patchItem(s.sessions, sid, (x) => ({ ...x, state: { ...x.state, status: "reclaimed", pendingUiCount: 0 } })) }));
  }),

  renameSession: (sid, name) => !name.trim() ? Promise.resolve(false) : runApi("重命名对话失败", false, async () => {
    const u = await transport.api.updateSession(sid, { name: name.trim() });
    set((s) => ({ lastError: null, sessions: patchItem(s.sessions, sid, (x) => ({ ...x, name: u.name, updatedAt: u.updatedAt })) }));
    return true;
  }),

  archiveSession: (sid, archived) => runApi(archived ? "归档对话失败" : "恢复对话失败", false, async () => {
    const u = await transport.api.updateSession(sid, { archived }), wasActive = get().activeSessionId === sid;
    set((s) => ({ lastError: null, sessions: patchItem(s.sessions, sid, (x) => ({ ...x, archived: u.archived, state: archived ? { ...x.state, status: "reclaimed", pendingUiCount: 0 } : x.state })) }));
    if (archived && wasActive) await leaveActiveSession(get().sessions.find((x) => x.id !== sid && !x.archived) ?? null);
    else if (!archived && wasActive && !activeClient) set({ connectionStatus: "dormant" });
    useUiRequestStore.getState().pushNotification(archived ? "对话已归档" : "已恢复到对话列表", "info");
    return true;
  }),

  deleteSession: (sid) => runApi("删除对话失败", false, async () => {
    await transport.api.deleteSession(sid);
    const wasActive = get().activeSessionId === sid, remaining = get().sessions.filter((x) => x.id !== sid);
    set({ sessions: remaining, lastError: null });
    if (wasActive) await leaveActiveSession(remaining.find((x) => !x.archived) ?? null);
    useUiRequestStore.getState().pushNotification("对话已删除", "info");
    return true;
  }),

  async refreshSessions() {
    const pid = get().activeProjectId;
    if (!pid) return;
    const project = projGen, selection = sessGen, canUpdate = !activeClient, activeState = get().sessionState, req = ++sessListReq;
    try {
      const sessions = await transport.api.listSessions(pid);
      if (project !== projGen || req !== sessListReq) return;
      set((s) => {
        const sum = sessions.find((x) => x.id === s.activeSessionId);
        if (canUpdate && !activeClient && selection === sessGen && activeState === s.sessionState) return { sessions, sessionState: sum?.state ?? s.sessionState };
        const cur = s.sessions.find((x) => x.id === s.activeSessionId);
        return !cur ? { sessions } : { sessions: sum ? patchItem(sessions, cur.id, (x) => ({ ...x, name: cur.name ?? x.name, state: cur.state })) : [cur, ...sessions] };
      });
    } catch { /* ignore */ }
  },

  reconnect() {
    const sid = get().activeSessionId;
    if (!sid || isArchived(sid)) return;
    if (get().connectionStatus === "dormant" || get().sessionState?.status === "reclaimed" || !activeClient) void get().resumeSession(sid);
    else activeClient.reconnectNow();
  },

  async sendPrompt(input) {
    let sid = get().activeSessionId;
    if (sid && isArchived(sid)) return false;
    const project = projGen, startedFromDraft = !sid;
    let selection = sessGen;
    if (!sid) {
      if (!get().activeProjectId) return false;
      const created = await get().createSession();
      if (!created || project !== projGen || get().activeSessionId !== created.id || !activeClient || get().connectionStatus === "dormant") return false;
      sid = created.id; selection = sessGen;
    }
    return withConnectedClient(sid, selection, "连接尚未就绪，请稍后重试", (c) => {
      const fromDraft = startedFromDraft || get().draftSessionId === sid;
      if (fromDraft && draftModel) {
        const m = draftModel; draftModel = null;
        if (c.sendSetModel(m.provider, m.modelId, m.thinkingLevel)) {
          set((s) => ({ sessionState: s.sessionState && { ...s.sessionState, model: { provider: m.provider, modelId: m.modelId }, ...(m.thinkingLevel ? { thinkingLevel: m.thinkingLevel } : {}) } }));
        }
      }
      if (fromDraft && draftThinking) {
        const t = draftThinking; draftThinking = null;
        if (c.sendSetThinkingLevel(t)) set((s) => ({ sessionState: s.sessionState && { ...s.sessionState, thinkingLevel: t } }));
      }
      if (fromDraft && get().draftPermissionMode !== "default" && c.sendSetPermissionMode(get().draftPermissionMode)) setPermission(sid!, get().draftPermissionMode, true);
      if (fromDraft && get().draftSessionId === sid) set({ draftSessionId: null });
      return c.sendPrompt(input);
    });
  },

  abortRun: () => Boolean(activeClient?.sendAbort()),

  respondUi(response) {
    if (!activeClient) { useUiRequestStore.getState().pushNotification("连接未就绪，请先重试连接", "warning"); return false; }
    useUiRequestStore.getState().setSubmitting(response.id, true);
    const sent = activeClient.sendUiResponse(response);
    if (!sent) { useUiRequestStore.getState().setSubmitting(response.id, false); useUiRequestStore.getState().pushNotification("连接已断开，操作未送出", "warning"); }
    return sent;
  },

  compactSession(customInstructions) {
    const sid = get().activeSessionId;
    if (!sid) { useUiRequestStore.getState().pushNotification("当前尚无对话内容，无需压缩", "info"); return Promise.resolve(false); }
    return isArchived(sid) ? Promise.resolve(false) : withConnectedClient(sid, sessGen, "连接尚未就绪，暂无法压缩上下文", (c) => c.sendCompact(customInstructions));
  },

  selectModel: (provider, modelId, thinkingLevel) => syncModelPref(
    () => (thinkingLevel === undefined ? transport.api.setDefaultModel(provider, modelId) : transport.api.setDefaultModel(provider, modelId, thinkingLevel)),
    "切换模型失败", () => { draftModel = { provider, modelId, thinkingLevel }; draftThinking = null; },
    (c) => c.sendSetModel(provider, modelId, thinkingLevel),
    { model: { provider, modelId }, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) },
  ),

  setThinkingLevel: (level) => syncModelPref(
    () => transport.api.setDefaultThinkingLevel(level), "更新思考强度失败", () => { draftThinking = level; },
    (c) => c.sendSetThinkingLevel(level), { thinkingLevel: level },
  ),

  setPermissionMode(mode) {
    const sid = get().activeSessionId;
    if (!sid) { if (!get().activeProjectId) return Promise.resolve(false); set({ draftPermissionMode: mode }); return Promise.resolve(true); }
    return isArchived(sid) ? Promise.resolve(false) : withConnectedClient(sid, sessGen, "连接尚未就绪，暂无法切换权限模式", (c) => {
      const sent = c.sendSetPermissionMode(mode);
      if (sent) setPermission(sid, mode);
      return sent;
    });
  },

  clearError: () => set({ lastError: null }),
  dispose() {
    bootGen += 1; projReq += 1; resetActiveSession(true); stopTimer();
    set({ projects: [], activeProjectId: null, sessions: [], ...EMPTY_SESSION, mcpSummary: null, lastError: null, authRequired: false, initializing: false, draftFocusRevision: 0 });
  },
}));

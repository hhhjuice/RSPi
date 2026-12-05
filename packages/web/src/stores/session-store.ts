import type {
  PermissionMode,
  Project,
  RpcExtensionUIResponse,
  SessionListItem,
  SessionState,
  SlashCommandItem,
  ThinkingLevel,
} from "@rspi/protocol";
import { create } from "zustand";
import { dispatchServerMessage, extractPermissionMode, replayCustomEntries } from "@/protocol/event-router";
import { ApiError, restApi, type McpStatusResponse, type RestApi } from "@/protocol/rest";
import { SessionWsClient, type WsConnectionStatus } from "@/protocol/ws-client";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { useMapStore } from "@/stores/map-store";
import { createNoticeHistorySync } from "@/stores/notice-history";
import { currentRevision } from "@/stores/project-revision";
import { loadTaskDetail, usePlanStore } from "@/stores/plan-store";
import { useWorkspaceStore } from "@/stores/workspace-store";
import { isInteractiveUiRequest, useUiRequestStore } from "@/stores/ui-request-store";

export interface McpSummary {
  online: number;
  total: number;
  errorCount: number;
}

export interface SendPromptInput {
  text: string;
  attachments?: string[];
  files?: string[];
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  mode?: "steer" | "followUp";
}

export interface SessionStoreState {
  projects: Project[];
  activeProjectId: string | null;
  sessions: SessionListItem[];
  activeSessionId: string | null;
  /** 最近一次由草稿创建并选中的会话，用于保留正在发送的输入。 */
  draftSessionId: string | null;
  connectionStatus: WsConnectionStatus;
  lastSeq: number | null;
  lastEntryId: string | null;
  sessionState: SessionState | null;
  slashCommands: SlashCommandItem[];
  mcpSummary: McpSummary | null;
  lastError: string | null;
  authRequired: boolean;
  initializing: boolean;
  draftPermissionMode: PermissionMode;
  draftFocusRevision: number;
  bootstrap(): Promise<void>;
  registerProject(rootPath: string, name?: string): Promise<Project | null>;
  removeProject(projectId: string): Promise<void>;
  trustProject(projectId: string, trusted: boolean): Promise<boolean>;
  loadMcpStatus(projectId?: string): Promise<McpStatusResponse>;
  selectProject(projectId: string, preferredSessionId?: string | null): Promise<void>;
  startNewSession(): void;
  createSession(name?: string): Promise<SessionListItem | null>;
  selectSession(sessionId: string, options?: { autoResume?: boolean }): Promise<void>;
  resumeSession(sessionId?: string): Promise<boolean>;
  closeSession(sessionId: string): Promise<void>;
  renameSession(sessionId: string, name: string): Promise<boolean>;
  archiveSession(sessionId: string, archived: boolean): Promise<boolean>;
  deleteSession(sessionId: string): Promise<boolean>;
  refreshAssets(projectId: string): Promise<void>;
  refreshSessions(): Promise<void>;
  reconnect(): void;
  sendPrompt(input: SendPromptInput): Promise<boolean>;
  abortRun(): boolean;
  respondUi(response: RpcExtensionUIResponse): boolean;
  compactSession(customInstructions?: string): Promise<boolean>;
  selectModel(provider: string, modelId: string, thinkingLevel?: ThinkingLevel): Promise<boolean>;
  setThinkingLevel(level: ThinkingLevel): Promise<boolean>;
  setPermissionMode(mode: PermissionMode): Promise<boolean>;
  clearError(): void;
  dispose(): void;
}

interface TransportConfig {
  api: RestApi;
  WebSocketImpl?: typeof WebSocket;
  wsBaseUrl?: string;
  sidebarRefreshMs: number;
}

const SELECTION_STORAGE_KEY = "rspi.web.selection";

let transport: TransportConfig = {
  api: restApi,
  sidebarRefreshMs: 15_000,
};

let activeClient: SessionWsClient | null = null;
let sidebarTimer: ReturnType<typeof setInterval> | null = null;
let bootstrapGeneration = 0;
let projectGeneration = 0;
let projectListRequest = 0;
let mcpStatusRequest = 0;
let sessionGeneration = 0;
let sessionListRequest = 0;
let noticeHistory: ReturnType<typeof createNoticeHistorySync> | null = null;
let sessionLoad: { ready: Promise<void>; finish: () => void } | null = null;
let connectionWaiters: Array<(connected: boolean) => void> = [];
let pendingCreateSession: { projectId: string; promise: Promise<SessionListItem | null> } | null = null;
let pendingResumeSession: {
  project: number;
  selection: number;
  sessionId: string;
  promise: Promise<boolean>;
} | null = null;

function isSessionArchived(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return Boolean(useSessionStore.getState().sessions.find((item) => item.id === sessionId)?.archived);
}

export function configureSessionTransport(config: Partial<TransportConfig>): void {
  transport = {
    api: config.api ?? restApi,
    WebSocketImpl: config.WebSocketImpl,
    wsBaseUrl: config.wsBaseUrl,
    sidebarRefreshMs: config.sidebarRefreshMs ?? 15_000,
  };
}

function readStoredSelection(): { projectId?: string; sessionId?: string } {
  if (typeof window !== "undefined") {
    const hash = window.location.hash;
    const match = /^#\/projects\/([^/]+)(?:\/sessions\/([^/?#]+))?/.exec(hash);
    if (match) {
      try {
        return {
          projectId: decodeURIComponent(match[1]),
          sessionId: match[2] ? decodeURIComponent(match[2]) : undefined,
        };
      } catch {
        // 忽略畸形 URL hash
      }
    }
    try {
      const raw = window.localStorage.getItem(SELECTION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { projectId?: string; sessionId?: string };
        return { projectId: parsed.projectId, sessionId: parsed.sessionId };
      }
    } catch {
      // 忽略损坏的本地缓存
    }
  }
  return {};
}

function persistSelection(projectId: string | null, sessionId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (projectId) {
      window.localStorage.setItem(
        SELECTION_STORAGE_KEY,
        JSON.stringify({ projectId, sessionId: sessionId ?? undefined }),
      );
      const nextHash = sessionId
        ? `#/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`
        : `#/projects/${encodeURIComponent(projectId)}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, "", nextHash);
      }
    } else {
      window.localStorage.removeItem(SELECTION_STORAGE_KEY);
      if (window.location.hash) {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      }
    }
  } catch {
    // 忽略浏览器受限环境
  }
}

function flushConnectionWaiters(connected: boolean): void {
  const pending = connectionWaiters;
  connectionWaiters = [];
  for (const resolve of pending) resolve(connected);
}

function disconnectClient(): void {
  flushConnectionWaiters(false);
  if (activeClient) {
    const prev = activeClient;
    activeClient = null;
    prev.close();
  }
}

function cancelSessionLoad(): void {
  sessionLoad?.finish();
  sessionLoad = null;
}

function stopSidebarTimer(): void {
  if (sidebarTimer !== null) {
    clearInterval(sidebarTimer);
    sidebarTimer = null;
  }
}

function startSidebarTimer(): void {
  stopSidebarTimer();
  if (transport.sidebarRefreshMs <= 0) return;
  sidebarTimer = setInterval(() => {
    const { activeProjectId } = useSessionStore.getState();
    if (activeProjectId) {
      void useSessionStore.getState().refreshSessions();
    }
  }, transport.sidebarRefreshMs);
}

function handleApiError(error: unknown, fallbackMessage: string): void {
  const isApi = error instanceof ApiError;
  const message = isApi ? error.message : error instanceof Error ? error.message : fallbackMessage;
  if (isApi && error.status === 401) {
    useSessionStore.setState({ authRequired: true, lastError: message });
    return;
  }
  useSessionStore.setState({ lastError: message });
  const level = isApi && error.status === 503 ? "warning" : "error";
  useUiRequestStore.getState().pushNotification(message, level);
}

async function refreshProjects(): Promise<Project[]> {
  const request = ++projectListRequest;
  const projects = await transport.api.listProjects();
  if (request === projectListRequest) useSessionStore.setState({ projects });
  return projects;
}

function refreshTrustResources(): void {
  const { activeProjectId, loadMcpStatus } = useSessionStore.getState();
  useWorkspaceStore.getState().invalidate(["settings/project-trust"], false);
  useSessionStore.setState({ mcpSummary: null });
  void loadMcpStatus(activeProjectId ?? undefined).catch(() => {});
  void refreshProjects().catch(() => {});
}

function connectSessionWebSocket(sessionId: string): void {
  disconnectClient();
  let connectionGeneration = 0;
  let hasConnected = false;
  let refreshAfterReplay = false;
  const replayedTasks = new Set<string>();
  let syncedPendingDialogs = false;
  let expectedPendingUiCount: number | null = null;
  const replayedDialogIds = new Set<string>();
  const client = new SessionWsClient({
    sessionId,
    baseUrl: transport.wsBaseUrl,
    WebSocketImpl: transport.WebSocketImpl,
    getCursor: () => {
      const { lastSeq, lastEntryId } = useSessionStore.getState();
      return {
        ...(lastSeq !== null ? { lastSeq } : {}),
        ...(lastEntryId ? { lastEntryId } : {}),
      };
    },
    onStatusChange: (status) => {
      if (activeClient !== client) return;
      connectionGeneration += 1;
      if (status === "reconnecting" || status === "closed") {
        useUiRequestStore.getState().clearSubmitting();
      }
      const isReclaimed = useSessionStore.getState().sessionState?.status === "reclaimed";
      const effectiveStatus = status === "closed" && isReclaimed ? "dormant" : status;
      useSessionStore.setState({ connectionStatus: effectiveStatus });
      if (effectiveStatus === "connected") {
        syncedPendingDialogs = false;
        expectedPendingUiCount = null;
        replayedDialogIds.clear();
        refreshAfterReplay = hasConnected;
        hasConnected = true;
        replayedTasks.clear();
        useWorkspaceStore.setState(s => ({ reconnectVersion: s.reconnectVersion + 1 }));
        flushConnectionWaiters(true);
        void noticeHistory?.sync();
        const commandToken = sessionGeneration;
        void transport.api
          .getSessionCommands?.(sessionId)
          ?.then(({ commands }) => {
            if (commandToken === sessionGeneration && useSessionStore.getState().activeSessionId === sessionId) {
              useSessionStore.setState({ slashCommands: commands });
            }
          })
          .catch(() => {});
      } else if (effectiveStatus === "closed" || effectiveStatus === "dormant") {
        flushConnectionWaiters(false);
      }
    },
    onMessage: (frame) => {
      if (activeClient !== client) return;
      dispatchServerMessage(sessionId, frame, {
        onProjectTrustChange: refreshTrustResources,
        onCursor: ({ lastSeq, lastEntryId }) => {
          useSessionStore.setState((state) => ({
            lastSeq: lastSeq !== undefined ? lastSeq : state.lastSeq,
            lastEntryId: lastEntryId !== undefined ? lastEntryId : state.lastEntryId,
          }));
        },
        onLedgerReplay(taskId) {
          refreshAfterReplay = true;
          if (taskId) replayedTasks.add(taskId);
        },
        onSessionState: (sid, nextState) => {
          // Subscribe sends session_state after replay and its buffered tail.
          const pid = useSessionStore.getState().activeProjectId;
          if (refreshAfterReplay && pid) {
            refreshAfterReplay = false;
            void hydrateProjectResources(pid, projectGeneration, [...replayedTasks]);
            replayedTasks.clear();
          }
          const isCurrent = useSessionStore.getState().activeSessionId === sid;
          useSessionStore.setState((state) => ({
            sessionState: state.activeSessionId === sid ? nextState : state.sessionState,
            sessions: state.sessions.map((item) =>
              item.id === sid ? { ...item, state: nextState } : item,
            ),
            ...(nextState.status === "reclaimed" && state.activeSessionId === sid
              ? { connectionStatus: "dormant" as WsConnectionStatus }
              : {}),
          }));
          if (nextState.status === "reclaimed" && isCurrent) {
            disconnectClient();
            useSessionStore.setState({ connectionStatus: "dormant" });
          }
        },
        onSessionRenamed: (sid, name) => {
          useSessionStore.setState((state) => ({
            sessions: state.sessions.map((item) =>
              item.id === sid ? { ...item, name } : item,
            ),
          }));
        },
        onPermissionMode: (sid, permissionMode) => {
          useSessionStore.setState((state) => ({
            sessionState:
              state.activeSessionId === sid && state.sessionState
                ? { ...state.sessionState, permissionMode }
                : state.sessionState,
            sessions: state.sessions.map((item) =>
              item.id === sid ? { ...item, state: { ...item.state, permissionMode } } : item,
            ),
          }));
        },
        onCommandError: (message) => {
          useSessionStore.setState({ lastError: message });
        },
        onRefreshSessions: () => {
          void useSessionStore.getState().refreshSessions();
        },
        onCustomMessageEnd: () => noticeHistory?.request(),
      });
      if (!syncedPendingDialogs) {
        if (frame.type === "ui_request" && isInteractiveUiRequest(frame.request)) {
          replayedDialogIds.add(frame.request.id);
          if (expectedPendingUiCount !== null && replayedDialogIds.size >= expectedPendingUiCount) {
            syncedPendingDialogs = true;
            useUiRequestStore.getState().reconcilePendingDialogs(replayedDialogIds);
          }
        } else if (frame.type === "ui_resolved") {
          replayedDialogIds.delete(frame.id);
        } else if (frame.type === "session_state") {
          if (frame.state.status === "reclaimed" || frame.state.pendingUiCount === 0) {
            syncedPendingDialogs = true;
          } else if (typeof frame.state.pendingUiCount === "number") {
            expectedPendingUiCount = frame.state.pendingUiCount;
            if (replayedDialogIds.size >= expectedPendingUiCount) {
              syncedPendingDialogs = true;
              useUiRequestStore.getState().reconcilePendingDialogs(replayedDialogIds);
            }
          }
        }
      }
    },
    onSync: async () => {
      if (activeClient !== client) return;
      void noticeHistory?.sync();
      const generation = connectionGeneration;
      const wasDisconnected = client.isDisconnected();
      try {
        const latest = await transport.api.getSession(sessionId);
        if (activeClient !== client || generation !== connectionGeneration
          || !wasDisconnected || !client.isDisconnected() || latest.state.status !== "reclaimed") return;
        useSessionStore.setState((state) => ({
          sessionState: state.activeSessionId === sessionId ? latest.state : state.sessionState,
          sessions: state.sessions.map((item) =>
            item.id === sessionId ? latest : item,
          ),
        }));
        useUiRequestStore.getState().clearPendingDialogs();
        disconnectClient();
        useSessionStore.setState({ connectionStatus: "dormant" });
      } catch {
        // 网络抖动时等待重连循环恢复
      }
    },
  });
  activeClient = client;
  client.connect();
}

function waitForConnected(timeoutMs = 10_000): Promise<boolean> {
  if (useSessionStore.getState().connectionStatus === "connected" && activeClient) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connectionWaiters = connectionWaiters.filter((fn) => fn !== done);
      resolve(result);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    connectionWaiters.push(done);
  });
}

async function loadProjectAssets(projectId: string, token: number, atRequest = currentRevision()): Promise<void> {
  const rows = await transport.api.listAssets(projectId);
  if (token === projectGeneration && useSessionStore.getState().activeProjectId === projectId) {
    useAssetStore.getState().hydrateAssets(rows, atRequest);
  }
}

async function hydrateProjectResources(projectId: string, token: number, replayedTasks: string[] = []): Promise<void> {
  const api = transport.api;
  const isCurrent = () => token === projectGeneration;
  const atRequest = currentRevision();
  const assets = loadProjectAssets(projectId, token, atRequest);
  const ids = new Set(replayedTasks);
  const currentTask = usePlanStore.getState().activeTaskId;
  if (currentTask) ids.add(currentTask);
  const details = [...ids].map(id => loadTaskDetail(api, projectId, id, isCurrent));
  const tasks = api.listTasks(projectId).then(async rows => {
    if (!isCurrent()) return;
    usePlanStore.getState().hydrateTasks(rows, atRequest);
    const selected = usePlanStore.getState().activeTaskId;
    if (selected && !ids.has(selected)) await loadTaskDetail(api, projectId, selected, isCurrent);
  });
  await Promise.allSettled([assets, tasks, ...details]);
}

export const useSessionStore = create<SessionStoreState>((set, get) => ({
  projects: [],
  activeProjectId: null,
  sessions: [],
  activeSessionId: null,
  draftSessionId: null,
  connectionStatus: "idle",
  lastSeq: null,
  lastEntryId: null,
  sessionState: null,
  slashCommands: [],
  mcpSummary: null,
  lastError: null,
  authRequired: false,
  initializing: false,
  draftPermissionMode: "default",
  draftFocusRevision: 0,

  async bootstrap() {
    const token = ++bootstrapGeneration;
    const initialProjectGeneration = projectGeneration;
    set({ initializing: true, lastError: null, authRequired: false });
    const stored = readStoredSelection();

    try {
      const projects = await refreshProjects();
      if (token !== bootstrapGeneration) return;
      set({ authRequired: false });
      if (initialProjectGeneration !== projectGeneration) return;
      const chosenProject =
        projects.find((p) => p.id === stored.projectId) ?? projects[0] ?? null;
      if (chosenProject) {
        await get().selectProject(chosenProject.id, stored.sessionId ?? null);
        if (token === bootstrapGeneration && get().activeProjectId !== null) {
          startSidebarTimer();
        }
      } else {
        persistSelection(null, null);
        void get().loadMcpStatus().catch(() => {});
      }
    } catch (error) {
      if (token === bootstrapGeneration) handleApiError(error, "初始化项目列表失败");
    } finally {
      if (token === bootstrapGeneration) {
        set({ initializing: false });
      }
    }
  },

  async registerProject(rootPath, name) {
    try {
      const created = await transport.api.registerProject(rootPath, name);
      await refreshProjects();
      set({ lastError: null });
      await get().selectProject(created.id, null);
      startSidebarTimer();
      return created;
    } catch (error) {
      handleApiError(error, "登记项目失败");
      return null;
    }
  },

  async removeProject(projectId) {
    try {
      await transport.api.removeProject(projectId);
      const projects = await refreshProjects();
      const wasActive = get().activeProjectId === projectId;
      set({ lastError: null });
      if (wasActive) {
        projectGeneration += 1;
        sessionGeneration += 1;
        pendingCreateSession = null;
        pendingResumeSession = null;
        cancelSessionLoad();
        noticeHistory = null;
        disconnectClient();
        useChatStore.getState().reset();
        useUiRequestStore.getState().resetSessionState();
        usePlanStore.getState().reset();
        useAssetStore.getState().reset();
        useMapStore.getState().reset();
        useWorkspaceStore.setState({ versions: Object.create(null), fileReference: null });
        const nextProject = projects[0] ?? null;
        if (nextProject) {
          await get().selectProject(nextProject.id, null);
        } else {
          stopSidebarTimer();
          set({
            activeProjectId: null,
            sessions: [],
            activeSessionId: null,
            draftSessionId: null,
            sessionState: null,
            slashCommands: [],
            connectionStatus: "idle",
            mcpSummary: null,
            lastSeq: null,
            lastEntryId: null,
          });
          persistSelection(null, null);
          void get().loadMcpStatus().catch(() => {});
        }
      }
    } catch (error) {
      handleApiError(error, "移除项目失败");
    }
  },

  async trustProject(projectId, trusted) {
    const generation = bootstrapGeneration;
    try {
      const updated = await transport.api.setProjectTrust(projectId, trusted);
      if (generation !== bootstrapGeneration) return true;
      set((state) => ({
        projects: state.projects.map((item) => (item.id === projectId ? updated : item)),
        lastError: null,
      }));
      refreshTrustResources();
      useUiRequestStore
        .getState()
        .pushNotification(
          updated.trusted ? "已信任该项目，新对话将启用项目配置" : "已取消项目信任",
          "info",
        );
      return true;
    } catch (error) {
      handleApiError(error, "更新项目信任状态失败");
      return false;
    }
  },

  async loadMcpStatus(projectId) {
    const generation = projectGeneration;
    const selected = (get().activeProjectId ?? undefined) === projectId;
    const request = selected ? ++mcpStatusRequest : 0;
    const report = await transport.api.getMcpSettings(projectId);
    if (selected && generation === projectGeneration && request === mcpStatusRequest) {
      set({
        mcpSummary: {
          online: report.servers.filter((server) => server.enabled && server.state === "connected").length,
          total: report.servers.length,
          errorCount: report.errorCount,
        },
      });
    }
    return report;
  },

  async selectProject(projectId, preferredSessionId = null) {
    const token = ++projectGeneration;
    const selection = ++sessionGeneration;
    pendingCreateSession = null;
    pendingResumeSession = null;
    cancelSessionLoad();
    noticeHistory = null;
    disconnectClient();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
    useMapStore.getState().reset();
    useWorkspaceStore.setState({ versions: Object.create(null), fileReference: null });

    set({
      activeProjectId: projectId,
      sessions: [],
      activeSessionId: null,
      draftSessionId: null,
      sessionState: null,
      slashCommands: [],
      connectionStatus: "idle",
      mcpSummary: null,
      lastSeq: null,
      lastEntryId: null,
      lastError: null,
      draftPermissionMode: "default",
    });

    void get().loadMcpStatus(projectId).catch(() => {});

    try {
      const sessions = await transport.api.listSessions(projectId);
      if (token !== projectGeneration) return;
      if (selection !== sessionGeneration) {
        set((state) => ({
          sessions: [
            ...state.sessions,
            ...sessions.filter((item) => !state.sessions.some((current) => current.id === item.id)),
          ],
        }));
        return;
      }
      set({ sessions });

      const chosen =
        sessions.find((item) => item.id === preferredSessionId) ??
        sessions.find((item) => !item.archived) ??
        null;
      if (chosen) {
        await get().selectSession(chosen.id);
      } else {
        void hydrateProjectResources(projectId, token);
        persistSelection(projectId, null);
      }
    } catch (error) {
      if (token === projectGeneration) handleApiError(error, "加载项目会话失败");
    }
  },

  startNewSession() {
    const projectId = get().activeProjectId;
    if (!projectId) return;
    sessionGeneration += 1;
    pendingCreateSession = null;
    pendingResumeSession = null;
    if (get().activeSessionId === null) {
      set((state) => ({
        draftSessionId: null,
        lastError: null,
        draftFocusRevision: state.draftFocusRevision + 1,
      }));
      return;
    }
    cancelSessionLoad();
    noticeHistory = null;
    disconnectClient();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    set((state) => ({
      activeSessionId: null,
      draftSessionId: null,
      sessionState: null,
      slashCommands: [],
      connectionStatus: "idle",
      lastSeq: null,
      lastEntryId: null,
      lastError: null,
      draftPermissionMode: "default",
      draftFocusRevision: state.draftFocusRevision + 1,
    }));
    persistSelection(projectId, null);
  },

  async createSession(name) {
    const projectId = get().activeProjectId;
    if (!projectId) return null;
    if (!name && pendingCreateSession?.projectId === projectId) {
      return pendingCreateSession.promise;
    }
    const project = projectGeneration;
    const selection = sessionGeneration;
    const task = (async (): Promise<SessionListItem | null> => {
      try {
        const created = await transport.api.createSession(projectId, name);
        if (project !== projectGeneration || get().activeProjectId !== projectId) return created;
        set((state) => ({
          sessions: [created, ...state.sessions.filter((item) => item.id !== created.id)],
          lastError: null,
        }));
        if (selection !== sessionGeneration) return created;
        await get().selectSession(created.id, { autoResume: true });
        if (get().activeSessionId === created.id) {
          await get().resumeSession(created.id);
        }
        return created;
      } catch (error) {
        handleApiError(error, "创建会话失败");
        return null;
      }
    })();
    if (!name) {
      pendingCreateSession = { projectId, promise: task };
    }
    try {
      return await task;
    } finally {
      if (pendingCreateSession?.promise === task) {
        pendingCreateSession = null;
      }
    }
  },

  async selectSession(sessionId, options) {
    const autoResume = options?.autoResume === true;
    const token = ++sessionGeneration;
    pendingResumeSession = null;
    cancelSessionLoad();
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const load = { ready, finish };
    sessionLoad = load;
    const noticeSync = createNoticeHistorySync(sessionId, transport.api, () => token === sessionGeneration);
    noticeHistory = noticeSync;
    disconnectClient();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();

    const projectId = get().activeProjectId;
    const summary = get().sessions.find((item) => item.id === sessionId) ?? null;

    set({
      activeSessionId: sessionId,
      draftSessionId: autoResume && get().activeSessionId === null ? sessionId : null,
      sessionState: summary?.state ?? null,
      slashCommands: [],
      connectionStatus: autoResume ? "connecting" : "idle",
      lastSeq: null,
      lastEntryId: null,
      lastError: null,
    });
    persistSelection(projectId, sessionId);
    if (projectId) void hydrateProjectResources(projectId, projectGeneration);

    try {
      const [entriesResult, freshSummary] = await Promise.all([
        transport.api.getSessionEntries(sessionId),
        transport.api.getSession(sessionId).catch(() => summary),
      ]);
      if (token !== sessionGeneration) return;

      useChatStore.getState().hydrateEntries(entriesResult.entries, entriesResult.leafId);
      replayCustomEntries(entriesResult.entries);

      const lastEntryId = entriesResult.entries.at(-1)?.id ?? null;
      noticeSync.seed(lastEntryId);
      const historyPermissionMode = extractPermissionMode(entriesResult.entries);
      const baseState = freshSummary?.state ?? summary?.state ?? { status: "reclaimed" as const };
      const resolvedState: SessionState = {
        ...baseState,
        permissionMode: baseState.permissionMode ?? historyPermissionMode ?? "default",
      };

      set((state) => ({
        lastEntryId,
        lastSeq: lastEntryId ? 0 : null,
        sessionState: resolvedState,
        sessions: freshSummary
          ? state.sessions.map((item) => (item.id === sessionId ? freshSummary : item))
          : state.sessions,
      }));

      if (Boolean(freshSummary?.archived ?? summary?.archived)) {
        // 已归档对话为只读模式，不建立活跃连接或唤醒进程
        set({ connectionStatus: "idle" });
        return;
      }

      if (resolvedState.status === "reclaimed") {
        // 冷会话采用惰性只读浏览，不占用 maxSessions=4 进程槽位；新建会话直接过渡到连接中，避免闪现休眠态
        set({ connectionStatus: autoResume ? "connecting" : "dormant" });
        return;
      }

      connectSessionWebSocket(sessionId);
    } catch (error) {
      if (token === sessionGeneration) handleApiError(error, "加载会话历史失败");
    } finally {
      load.finish();
      if (sessionLoad === load) sessionLoad = null;
    }
  },

  async resumeSession(sessionId) {
    const targetId = sessionId ?? get().activeSessionId;
    if (!targetId || isSessionArchived(targetId)) return false;
    const project = projectGeneration;
    const selection = sessionGeneration;
    if (
      pendingResumeSession &&
      pendingResumeSession.project === project &&
      pendingResumeSession.selection === selection &&
      pendingResumeSession.sessionId === targetId
    ) {
      return pendingResumeSession.promise;
    }
    const wasActive = get().activeSessionId === targetId;
    const task = (async (): Promise<boolean> => {
      if (wasActive && sessionLoad) {
        await sessionLoad.ready;
        if (selection !== sessionGeneration) return false;
      }
      try {
        const opened = await transport.api.openSession(targetId);
        if (project !== projectGeneration) return false;
        const isCurrent = wasActive && selection === sessionGeneration && get().activeSessionId === targetId;
        set((state) => ({
          lastError: null,
          sessionState: isCurrent ? opened.state : state.sessionState,
          sessions: state.sessions.map((item) =>
            item.id === targetId && (isCurrent || state.activeSessionId !== targetId) ? opened : item,
          ),
        }));
        if (isCurrent) {
          connectSessionWebSocket(targetId);
        }
        return true;
      } catch (error) {
        if (project === projectGeneration && selection === sessionGeneration) {
          handleApiError(error, "恢复会话失败");
        }
        if (selection === sessionGeneration && get().activeSessionId === targetId && !activeClient) {
          set({ connectionStatus: "dormant" });
        }
        return false;
      }
    })();
    pendingResumeSession = { project, selection, sessionId: targetId, promise: task };
    try {
      return await task;
    } finally {
      if (pendingResumeSession?.promise === task) {
        pendingResumeSession = null;
      }
    }
  },

  async closeSession(sessionId) {
    try {
      await transport.api.closeSession(sessionId);
      if (get().activeSessionId === sessionId) {
        disconnectClient();
        useUiRequestStore.getState().resetSessionState();
        set({
          connectionStatus: "dormant",
          sessionState: { status: "reclaimed", pendingUiCount: 0 },
        });
      }
      set((state) => ({
        sessions: state.sessions.map((item) =>
          item.id === sessionId
            ? { ...item, state: { ...item.state, status: "reclaimed", pendingUiCount: 0 } }
            : item,
        ),
      }));
    } catch (error) {
      handleApiError(error, "未能关闭对话，请重试");
    }
  },

  async renameSession(sessionId, name) {
    const trimmed = name.trim();
    if (!trimmed) return false;
    try {
      const updated = await transport.api.updateSession(sessionId, { name: trimmed });
      set((state) => ({
        lastError: null,
        sessions: state.sessions.map((item) =>
          item.id === sessionId ? { ...item, name: updated.name, updatedAt: updated.updatedAt } : item,
        ),
      }));
      return true;
    } catch (error) {
      handleApiError(error, "重命名对话失败");
      return false;
    }
  },

  async archiveSession(sessionId, archived) {
    try {
      const updated = await transport.api.updateSession(sessionId, { archived });
      const wasActive = get().activeSessionId === sessionId;
      set((state) => ({
        lastError: null,
        sessions: state.sessions.map((item) =>
          item.id === sessionId
            ? {
                ...item,
                archived: updated.archived,
                state: archived ? { ...item.state, status: "reclaimed", pendingUiCount: 0 } : item.state,
              }
            : item,
        ),
      }));
      if (archived && wasActive) {
        const next = get().sessions.find((item) => item.id !== sessionId && !item.archived);
        if (next) {
          await get().selectSession(next.id);
        } else {
          sessionGeneration += 1;
          pendingResumeSession = null;
          cancelSessionLoad();
          noticeHistory = null;
          disconnectClient();
          useChatStore.getState().reset();
          useUiRequestStore.getState().resetSessionState();
          const projectId = get().activeProjectId;
          set({
            activeSessionId: null,
            draftSessionId: null,
            sessionState: null,
            slashCommands: [],
            connectionStatus: "idle",
            lastSeq: null,
            lastEntryId: null,
            draftPermissionMode: "default",
          });
          persistSelection(projectId, null);
        }
      } else if (!archived && wasActive && !activeClient) {
        set({ connectionStatus: "dormant" });
      }
      useUiRequestStore
        .getState()
        .pushNotification(archived ? "对话已归档" : "已恢复到对话列表", "info");
      return true;
    } catch (error) {
      handleApiError(error, archived ? "归档对话失败" : "恢复对话失败");
      return false;
    }
  },

  async deleteSession(sessionId) {
    try {
      await transport.api.deleteSession(sessionId);
      const wasActive = get().activeSessionId === sessionId;
      const remaining = get().sessions.filter((item) => item.id !== sessionId);
      set({ sessions: remaining, lastError: null });
      if (wasActive) {
        const next = remaining.find((item) => !item.archived) ?? null;
        if (next) {
          await get().selectSession(next.id);
        } else {
          sessionGeneration += 1;
          pendingResumeSession = null;
          cancelSessionLoad();
          noticeHistory = null;
          disconnectClient();
          useChatStore.getState().reset();
          useUiRequestStore.getState().resetSessionState();
          const projectId = get().activeProjectId;
          set({
            activeSessionId: null,
            draftSessionId: null,
            sessionState: null,
            slashCommands: [],
            connectionStatus: "idle",
            lastSeq: null,
            lastEntryId: null,
            draftPermissionMode: "default",
          });
          persistSelection(projectId, null);
        }
      }
      useUiRequestStore.getState().pushNotification("对话已删除", "info");
      return true;
    } catch (error) {
      handleApiError(error, "删除对话失败");
      return false;
    }
  },

  async refreshAssets(projectId) {
    if (get().activeProjectId === projectId) await loadProjectAssets(projectId, projectGeneration);
  },

  async refreshSessions() {
    const projectId = get().activeProjectId;
    if (!projectId) return;
    const project = projectGeneration;
    const selection = sessionGeneration;
    const canUpdateActive = !activeClient;
    const activeState = get().sessionState;
    const request = ++sessionListRequest;
    try {
      const sessions = await transport.api.listSessions(projectId);
      if (project !== projectGeneration || request !== sessionListRequest) return;
      set((state) => {
        const activeSummary = sessions.find((item) => item.id === state.activeSessionId);
        if (canUpdateActive && !activeClient && selection === sessionGeneration && activeState === state.sessionState) {
          return { sessions, sessionState: activeSummary?.state ?? state.sessionState };
        }
        const current = state.sessions.find((item) => item.id === state.activeSessionId);
        if (!current) return { sessions };
        return {
          sessions: activeSummary
            ? sessions.map((item) => item.id === current.id
              ? { ...item, name: current.name ?? item.name, state: current.state } : item)
            : [current, ...sessions],
        };
      });
    } catch {
      // 后台轮询失败静默忽略，等待下次同步
    }
  },

  reconnect() {
    const sid = get().activeSessionId;
    if (!sid || isSessionArchived(sid)) return;
    if (
      get().connectionStatus === "dormant" ||
      get().sessionState?.status === "reclaimed" ||
      !activeClient
    ) {
      void get().resumeSession(sid);
      return;
    }
    activeClient.reconnectNow();
  },

  async sendPrompt(input) {
    let sid = get().activeSessionId;
    if (sid && isSessionArchived(sid)) return false;

    const project = projectGeneration;
    let selection = sessionGeneration;
    const startedFromDraft = !sid;

    if (!sid) {
      const projectId = get().activeProjectId;
      if (!projectId) return false;
      const created = await get().createSession();
      if (!created || project !== projectGeneration || get().activeSessionId !== created.id) {
        return false;
      }
      sid = created.id;
      selection = sessionGeneration;
    } else {
      if (sessionLoad) {
        await sessionLoad.ready;
        if (selection !== sessionGeneration || isSessionArchived(sid)) return false;
      }

      if (
        !activeClient ||
        get().connectionStatus === "dormant" ||
        get().connectionStatus === "closed" ||
        get().sessionState?.status === "reclaimed"
      ) {
        const resumed = await get().resumeSession(sid);
        if (!resumed || selection !== sessionGeneration) return false;
      }
    }

    const ready = await waitForConnected();
    if (!ready || !activeClient || selection !== sessionGeneration || isSessionArchived(sid)) {
      if (selection === sessionGeneration && !isSessionArchived(sid)) {
        const message = "连接尚未就绪，请稍后重试";
        set({ lastError: message });
        useUiRequestStore.getState().pushNotification(message, "warning");
      }
      return false;
    }

    const pendingDraftPermission =
      (startedFromDraft || get().draftSessionId === sid) && get().draftPermissionMode !== "default"
        ? get().draftPermissionMode
        : null;
    if (pendingDraftPermission) {
      const permSent = activeClient.sendSetPermissionMode(pendingDraftPermission);
      if (permSent) {
        set((state) => ({
          draftPermissionMode: "default",
          sessionState: state.sessionState
            ? { ...state.sessionState, permissionMode: pendingDraftPermission }
            : state.sessionState,
          sessions: state.sessions.map((item) =>
            item.id === sid ? { ...item, state: { ...item.state, permissionMode: pendingDraftPermission } } : item,
          ),
        }));
      }
    }

    return activeClient.sendPrompt(input);
  },

  abortRun() {
    if (!activeClient) return false;
    return activeClient.sendAbort();
  },

  respondUi(response) {
    if (!activeClient) {
      useUiRequestStore.getState().pushNotification("连接未就绪，请先重试连接", "warning");
      return false;
    }
    useUiRequestStore.getState().setSubmitting(response.id, true);
    const sent = activeClient.sendUiResponse(response);
    if (!sent) {
      useUiRequestStore.getState().setSubmitting(response.id, false);
      useUiRequestStore.getState().pushNotification("连接已断开，操作未送出", "warning");
    }
    return sent;
  },

  async compactSession(customInstructions) {
    const sid = get().activeSessionId;
    if (!sid) {
      useUiRequestStore.getState().pushNotification("当前尚无对话内容，无需压缩", "info");
      return false;
    }
    if (isSessionArchived(sid)) return false;
    const selection = sessionGeneration;
    if (sessionLoad) {
      await sessionLoad.ready;
      if (selection !== sessionGeneration || isSessionArchived(sid)) return false;
    }
    if (
      !activeClient ||
      get().connectionStatus === "dormant" ||
      get().connectionStatus === "closed" ||
      get().sessionState?.status === "reclaimed"
    ) {
      const resumed = await get().resumeSession(sid);
      if (!resumed || selection !== sessionGeneration) return false;
    }
    const ready = await waitForConnected();
    if (!ready || !activeClient || selection !== sessionGeneration) {
      if (selection === sessionGeneration) {
        const message = "连接尚未就绪，暂无法压缩上下文";
        set({ lastError: message });
        useUiRequestStore.getState().pushNotification(message, "warning");
      }
      return false;
    }
    return activeClient.sendCompact(customInstructions);
  },

  async selectModel(provider, modelId, thinkingLevel) {
    const sid = get().activeSessionId;
    const selection = sessionGeneration;
    try {
      if (thinkingLevel === undefined) await transport.api.setDefaultModel(provider, modelId);
      else await transport.api.setDefaultModel(provider, modelId, thinkingLevel);
      useWorkspaceStore.getState().invalidate(["settings/models"], false);
    } catch (error) {
      handleApiError(error, "切换模型失败");
      return false;
    }

    if (!sid || isSessionArchived(sid)) return true;
    if (selection !== sessionGeneration) return false;
    if (sessionLoad) {
      await sessionLoad.ready;
      if (selection !== sessionGeneration || isSessionArchived(sid)) return false;
    }

    if (
      !activeClient ||
      get().connectionStatus === "dormant" ||
      get().connectionStatus === "closed" ||
      get().sessionState?.status === "reclaimed"
    ) {
      const resumed = await get().resumeSession(sid);
      if (!resumed || selection !== sessionGeneration) return false;
    }

    const ready = await waitForConnected();
    if (!ready || !activeClient || selection !== sessionGeneration) return false;
    const sent = activeClient.sendSetModel(provider, modelId, thinkingLevel);
    if (sent) {
      set((state) => ({
        sessionState: state.sessionState && {
          ...state.sessionState,
          model: { provider, modelId },
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        },
      }));
    }
    return sent;
  },

  async setThinkingLevel(level) {
    const sid = get().activeSessionId;
    const selection = sessionGeneration;
    try {
      await transport.api.setDefaultThinkingLevel(level);
      useWorkspaceStore.getState().invalidate(["settings/models"], false);
    } catch (error) {
      handleApiError(error, "更新思考强度失败");
      return false;
    }

    if (!sid || isSessionArchived(sid)) return true;
    if (selection !== sessionGeneration) return false;
    if (sessionLoad) {
      await sessionLoad.ready;
      if (selection !== sessionGeneration || isSessionArchived(sid)) return false;
    }

    if (
      !activeClient ||
      get().connectionStatus === "dormant" ||
      get().connectionStatus === "closed" ||
      get().sessionState?.status === "reclaimed"
    ) {
      const resumed = await get().resumeSession(sid);
      if (!resumed || selection !== sessionGeneration) return false;
    }

    const ready = await waitForConnected();
    if (!ready || !activeClient || selection !== sessionGeneration) return false;
    const sent = activeClient.sendSetThinkingLevel(level);
    if (sent) {
      set((state) => ({
        sessionState: state.sessionState && { ...state.sessionState, thinkingLevel: level },
      }));
    }
    return sent;
  },

  async setPermissionMode(mode) {
    const sid = get().activeSessionId;
    if (!sid) {
      if (!get().activeProjectId) return false;
      set({ draftPermissionMode: mode });
      return true;
    }
    if (isSessionArchived(sid)) return false;
    const selection = sessionGeneration;
    if (sessionLoad) {
      await sessionLoad.ready;
      if (selection !== sessionGeneration || isSessionArchived(sid)) return false;
    }

    if (
      !activeClient ||
      get().connectionStatus === "dormant" ||
      get().connectionStatus === "closed" ||
      get().sessionState?.status === "reclaimed"
    ) {
      const resumed = await get().resumeSession(sid);
      if (!resumed || selection !== sessionGeneration) return false;
    }

    const ready = await waitForConnected();
    if (!ready || !activeClient || selection !== sessionGeneration) {
      if (selection === sessionGeneration) {
        const message = "连接尚未就绪，暂无法切换权限模式";
        set({ lastError: message });
        useUiRequestStore.getState().pushNotification(message, "warning");
      }
      return false;
    }

    const sent = activeClient.sendSetPermissionMode(mode);
    if (sent) {
      set((state) => ({
        sessionState: state.sessionState ? { ...state.sessionState, permissionMode: mode } : state.sessionState,
        sessions: state.sessions.map((item) =>
          item.id === sid ? { ...item, state: { ...item.state, permissionMode: mode } } : item,
        ),
      }));
    }
    return sent;
  },

  clearError() {
    set({ lastError: null });
  },

  dispose() {
    bootstrapGeneration += 1;
    projectGeneration += 1;
    projectListRequest += 1;
    sessionGeneration += 1;
    pendingCreateSession = null;
    pendingResumeSession = null;
    cancelSessionLoad();
    noticeHistory = null;
    stopSidebarTimer();
    disconnectClient();
    set({
      projects: [],
      activeProjectId: null,
      sessions: [],
      activeSessionId: null,
      draftSessionId: null,
      connectionStatus: "idle",
      lastSeq: null,
      lastEntryId: null,
      sessionState: null,
      slashCommands: [],
      mcpSummary: null,
      lastError: null,
      authRequired: false,
      initializing: false,
      draftPermissionMode: "default",
      draftFocusRevision: 0,
    });
  },
}));

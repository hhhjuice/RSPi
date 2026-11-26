import type {
  Project,
  RpcExtensionUIResponse,
  SessionListItem,
  SessionState,
} from "@rspi/protocol";
import { create } from "zustand";
import { dispatchServerMessage, replayCustomEntries } from "@/protocol/event-router";
import { ApiError, restApi, type RestApi } from "@/protocol/rest";
import { SessionWsClient, type WsConnectionStatus } from "@/protocol/ws-client";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { useMapStore } from "@/stores/map-store";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

export interface McpSummary {
  online: number;
  total: number;
  errorCount: number;
}

export interface SendPromptInput {
  text: string;
  attachments?: string[];
  mode?: "steer" | "followUp";
}

export interface SessionStoreState {
  projects: Project[];
  activeProjectId: string | null;
  sessions: SessionListItem[];
  activeSessionId: string | null;
  connectionStatus: WsConnectionStatus;
  lastSeq: number | null;
  lastEntryId: string | null;
  sessionState: SessionState | null;
  mcpSummary: McpSummary | null;
  lastError: string | null;
  authRequired: boolean;
  initializing: boolean;
  bootstrap(): Promise<void>;
  registerProject(rootPath: string, name?: string): Promise<Project | null>;
  removeProject(projectId: string): Promise<void>;
  selectProject(projectId: string, preferredSessionId?: string | null): Promise<void>;
  createSession(name?: string): Promise<SessionListItem | null>;
  selectSession(sessionId: string): Promise<void>;
  resumeSession(sessionId?: string): Promise<boolean>;
  closeSession(sessionId: string): Promise<void>;
  refreshSessions(): Promise<void>;
  reconnect(): void;
  sendPrompt(input: SendPromptInput): Promise<boolean>;
  abortRun(): boolean;
  respondUi(response: RpcExtensionUIResponse): boolean;
  compactSession(customInstructions?: string): boolean;
  setModel(provider: string, modelId: string): boolean;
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
let switchToken = 0;
let connectionWaiters: Array<(connected: boolean) => void> = [];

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
      return {
        projectId: decodeURIComponent(match[1]),
        sessionId: match[2] ? decodeURIComponent(match[2]) : undefined,
      };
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

function connectSessionWebSocket(sessionId: string): void {
  disconnectClient();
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
      if (status === "reconnecting" || status === "closed") {
        useUiRequestStore.getState().clearSubmitting();
      }
      const isReclaimed = useSessionStore.getState().sessionState?.status === "reclaimed";
      const effectiveStatus = status === "closed" && isReclaimed ? "dormant" : status;
      useSessionStore.setState({ connectionStatus: effectiveStatus });
      if (effectiveStatus === "connected") {
        flushConnectionWaiters(true);
      } else if (effectiveStatus === "closed" || effectiveStatus === "dormant") {
        flushConnectionWaiters(false);
      }
    },
    onMessage: (frame) => {
      if (activeClient !== client) return;
      dispatchServerMessage(sessionId, frame, {
        onCursor: ({ lastSeq, lastEntryId }) => {
          useSessionStore.setState((state) => ({
            lastSeq: lastSeq !== undefined ? lastSeq : state.lastSeq,
            lastEntryId: lastEntryId !== undefined ? lastEntryId : state.lastEntryId,
          }));
        },
        onSessionState: (sid, nextState) => {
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
        onCommandError: (message) => {
          useSessionStore.setState({ lastError: message });
        },
        onRefreshSessions: () => {
          void useSessionStore.getState().refreshSessions();
        },
      });
    },
    onSync: async () => {
      if (activeClient !== client) return;
      try {
        const latest = await transport.api.getSession(sessionId);
        if (activeClient !== client) return;
        useSessionStore.setState((state) => ({
          sessionState: state.activeSessionId === sessionId ? latest.state : state.sessionState,
          sessions: state.sessions.map((item) =>
            item.id === sessionId ? { ...item, name: latest.name, updatedAt: latest.updatedAt, state: latest.state } : item,
          ),
        }));
        if (latest.state.status === "reclaimed") {
          useUiRequestStore.getState().clearPendingDialogs();
          disconnectClient();
          useSessionStore.setState({ connectionStatus: "dormant" });
        } else if (latest.state.pendingUiCount === 0) {
          useUiRequestStore.getState().clearPendingDialogs();
        }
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

async function hydrateProjectResources(projectId: string, token: number): Promise<void> {
  const [assetsResult, tasksResult] = await Promise.allSettled([
    transport.api.listAssets(projectId),
    transport.api.listTasks(projectId),
  ]);
  if (token !== switchToken) return;
  if (assetsResult.status === "fulfilled") {
    useAssetStore.getState().hydrateAssets(assetsResult.value);
  }
  if (tasksResult.status === "fulfilled") {
    usePlanStore.getState().hydrateTasks(tasksResult.value);
    const activeTask = tasksResult.value[0];
    if (activeTask) {
      void transport.api
        .getTask(projectId, activeTask.taskId)
        .then((detail) => {
          if (token === switchToken) usePlanStore.getState().setTaskDetail(detail);
        })
        .catch(() => {});
    }
  }
}

export const useSessionStore = create<SessionStoreState>((set, get) => ({
  projects: [],
  activeProjectId: null,
  sessions: [],
  activeSessionId: null,
  connectionStatus: "idle",
  lastSeq: null,
  lastEntryId: null,
  sessionState: null,
  mcpSummary: null,
  lastError: null,
  authRequired: false,
  initializing: false,

  async bootstrap() {
    const token = ++switchToken;
    set({ initializing: true, lastError: null, authRequired: false });
    const stored = readStoredSelection();

    // 非阻塞查询 MCP 概况用于底部状态栏
    void transport.api
      .getMcpSettings()
      .then((report) => {
        if (token !== switchToken) return;
        const online = report.servers.filter(
          (server) => server.enabled && server.state === "connected",
        ).length;
        set({
          mcpSummary: {
            online,
            total: report.servers.length,
            errorCount: report.errorCount,
          },
        });
      })
      .catch(() => {
        // 缺少 MCP 或离线时保持 null 降级展示
      });

    try {
      const projects = await transport.api.listProjects();
      if (token !== switchToken) return;
      set({ projects, authRequired: false });
      const chosenProject =
        projects.find((p) => p.id === stored.projectId) ?? projects[0] ?? null;
      if (chosenProject) {
        await get().selectProject(chosenProject.id, stored.sessionId ?? null);
        if (get().activeProjectId === chosenProject.id) {
          startSidebarTimer();
        }
      } else {
        persistSelection(null, null);
      }
    } catch (error) {
      if (token === switchToken) handleApiError(error, "初始化项目列表失败");
    } finally {
      if (token === switchToken || get().initializing) {
        set({ initializing: false });
      }
    }
  },

  async registerProject(rootPath, name) {
    try {
      const created = await transport.api.registerProject(rootPath, name);
      const projects = await transport.api.listProjects();
      set({ projects, lastError: null });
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
      const projects = await transport.api.listProjects();
      const wasActive = get().activeProjectId === projectId;
      set({ projects, lastError: null });
      if (wasActive) {
        disconnectClient();
        useChatStore.getState().reset();
        useUiRequestStore.getState().resetSessionState();
        usePlanStore.getState().reset();
        useAssetStore.getState().reset();
        useMapStore.getState().reset();
        const nextProject = projects[0] ?? null;
        if (nextProject) {
          await get().selectProject(nextProject.id, null);
        } else {
          stopSidebarTimer();
          set({
            activeProjectId: null,
            sessions: [],
            activeSessionId: null,
            sessionState: null,
            connectionStatus: "idle",
            lastSeq: null,
            lastEntryId: null,
          });
          persistSelection(null, null);
        }
      }
    } catch (error) {
      handleApiError(error, "移除项目失败");
    }
  },

  async selectProject(projectId, preferredSessionId = null) {
    const token = ++switchToken;
    disconnectClient();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();
    usePlanStore.getState().reset();
    useAssetStore.getState().reset();
    useMapStore.getState().reset();

    set({
      activeProjectId: projectId,
      sessions: [],
      activeSessionId: null,
      sessionState: null,
      connectionStatus: "idle",
      lastSeq: null,
      lastEntryId: null,
      lastError: null,
    });

    try {
      const sessions = await transport.api.listSessions(projectId);
      if (token !== switchToken) return;
      set({ sessions });
      void hydrateProjectResources(projectId, token);

      const chosen =
        sessions.find((item) => item.id === preferredSessionId) ?? sessions[0] ?? null;
      if (chosen) {
        await get().selectSession(chosen.id);
      } else {
        persistSelection(projectId, null);
      }
    } catch (error) {
      if (token === switchToken) handleApiError(error, "加载项目会话失败");
    }
  },

  async createSession(name) {
    const projectId = get().activeProjectId;
    if (!projectId) return null;
    try {
      const created = await transport.api.createSession(projectId, name);
      if (get().activeProjectId !== projectId) return created;
      set((state) => ({
        sessions: [created, ...state.sessions.filter((item) => item.id !== created.id)],
        lastError: null,
      }));
      await get().selectSession(created.id);
      if (get().activeSessionId === created.id) {
        await get().resumeSession(created.id);
      }
      return created;
    } catch (error) {
      handleApiError(error, "创建会话失败");
      return null;
    }
  },

  async selectSession(sessionId) {
    const token = ++switchToken;
    disconnectClient();
    useChatStore.getState().reset();
    useUiRequestStore.getState().resetSessionState();

    const projectId = get().activeProjectId;
    const summary = get().sessions.find((item) => item.id === sessionId) ?? null;

    set({
      activeSessionId: sessionId,
      sessionState: summary?.state ?? null,
      connectionStatus: "idle",
      lastSeq: null,
      lastEntryId: null,
      lastError: null,
    });
    persistSelection(projectId, sessionId);

    try {
      const [entriesResult, freshSummary] = await Promise.all([
        transport.api.getSessionEntries(sessionId),
        transport.api.getSession(sessionId).catch(() => summary),
      ]);
      if (token !== switchToken) return;

      useChatStore.getState().hydrateEntries(entriesResult.entries, entriesResult.leafId);
      replayCustomEntries(entriesResult.entries);

      const lastEntryId = entriesResult.entries.at(-1)?.id ?? null;
      const resolvedState = freshSummary?.state ?? summary?.state ?? { status: "reclaimed" as const };

      set((state) => ({
        lastEntryId,
        lastSeq: lastEntryId ? 0 : null,
        sessionState: resolvedState,
        sessions: freshSummary
          ? state.sessions.map((item) => (item.id === sessionId ? freshSummary : item))
          : state.sessions,
      }));

      if (resolvedState.status === "reclaimed") {
        // 冷会话采用惰性只读浏览，不占用 maxSessions=4 进程槽位
        set({ connectionStatus: "dormant" });
        return;
      }

      connectSessionWebSocket(sessionId);
    } catch (error) {
      if (token === switchToken) handleApiError(error, "加载会话历史失败");
    }
  },

  async resumeSession(sessionId) {
    const targetId = sessionId ?? get().activeSessionId;
    if (!targetId) return false;
    try {
      const opened = await transport.api.openSession(targetId);
      set((state) => ({
        lastError: null,
        sessionState: state.activeSessionId === targetId ? opened.state : state.sessionState,
        sessions: state.sessions.map((item) => (item.id === targetId ? opened : item)),
      }));
      if (get().activeSessionId === targetId) {
        connectSessionWebSocket(targetId);
      }
      return true;
    } catch (error) {
      handleApiError(error, "恢复会话失败");
      if (get().activeSessionId === targetId && !activeClient) {
        set({ connectionStatus: "dormant" });
      }
      return false;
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
      handleApiError(error, "关闭会话进程失败");
    }
  },

  async refreshSessions() {
    const projectId = get().activeProjectId;
    if (!projectId) return;
    try {
      const sessions = await transport.api.listSessions(projectId);
      if (get().activeProjectId !== projectId) return;
      const activeId = get().activeSessionId;
      const activeSummary = sessions.find((item) => item.id === activeId);
      set((state) => ({
        sessions,
        sessionState: activeSummary ? activeSummary.state : state.sessionState,
      }));
      if (activeSummary?.state.status === "reclaimed" && activeClient) {
        useUiRequestStore.getState().clearPendingDialogs();
        disconnectClient();
        set({ connectionStatus: "dormant" });
      }
    } catch {
      // 后台轮询失败静默忽略，等待下次同步
    }
  },

  reconnect() {
    const sid = get().activeSessionId;
    if (!sid) return;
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
    const sid = get().activeSessionId;
    if (!sid) return false;

    if (
      !activeClient ||
      get().connectionStatus === "dormant" ||
      get().connectionStatus === "closed" ||
      get().sessionState?.status === "reclaimed"
    ) {
      const resumed = await get().resumeSession(sid);
      if (!resumed || get().activeSessionId !== sid) return false;
    }

    const ready = await waitForConnected();
    if (!ready || !activeClient || get().activeSessionId !== sid) {
      if (get().activeSessionId === sid) {
        const message = "WebSocket 连接尚未就绪，请稍后重试";
        set({ lastError: message });
        useUiRequestStore.getState().pushNotification(message, "warning");
      }
      return false;
    }

    return activeClient.sendPrompt(input);
  },

  abortRun() {
    if (!activeClient) return false;
    return activeClient.sendAbort();
  },

  respondUi(response) {
    if (!activeClient) {
      useUiRequestStore.getState().pushNotification("连接未就绪，请先重连会话", "warning");
      return false;
    }
    useUiRequestStore.getState().setSubmitting(response.id, true);
    const sent = activeClient.sendUiResponse(response);
    if (!sent) {
      useUiRequestStore.getState().setSubmitting(response.id, false);
      useUiRequestStore.getState().pushNotification("连接已断开，审批回复未送出", "warning");
    }
    return sent;
  },

  compactSession(customInstructions) {
    if (!activeClient) return false;
    return activeClient.sendCompact(customInstructions);
  },

  setModel(provider, modelId) {
    if (!activeClient) return false;
    return activeClient.sendSetModel(provider, modelId);
  },

  clearError() {
    set({ lastError: null });
  },

  dispose() {
    switchToken += 1;
    stopSidebarTimer();
    disconnectClient();
    set({
      projects: [],
      activeProjectId: null,
      sessions: [],
      activeSessionId: null,
      connectionStatus: "idle",
      lastSeq: null,
      lastEntryId: null,
      sessionState: null,
      mcpSummary: null,
      lastError: null,
      authRequired: false,
      initializing: false,
    });
  },
}));

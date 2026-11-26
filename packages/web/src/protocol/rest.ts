import type {
  GeoAsset,
  Plan,
  Project,
  SessionEntry,
  SessionListItem,
} from "@rspi/protocol";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface SessionEntriesResponse {
  entries: SessionEntry[];
  leafId: string | null;
}

export interface TaskSummary {
  taskId: string;
  goal: string;
  status: string;
}

export interface TaskDetail extends TaskSummary {
  plan: Plan | null;
  manifest: unknown | null;
}

export interface McpStatusResponse {
  servers: Array<{
    name: string;
    enabled: boolean;
    state: string;
    tools: string[];
  }>;
  errorCount: number;
}

export interface ModelSettingsResponse {
  models: Array<{
    provider: string;
    id: string;
    name: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: string[];
    reasoning?: boolean;
  }>;
  defaultModel: { provider: string; modelId: string } | null;
}

export interface AssetQueryFilters {
  taskId?: string;
  kind?: GeoAsset["kind"];
  q?: string;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function buildQuery(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, value);
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

export function createRestApi(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      let message = `请求失败 (${response.status})`;
      try {
        const parsed = (await response.json()) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          message = parsed.error;
        }
      } catch {
        // 非 JSON 错误体保留默认状态文案
      }
      throw new ApiError(response.status, message);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  return {
    listProjects(): Promise<Project[]> {
      return request("GET", "/api/projects");
    },
    registerProject(rootPath: string, name?: string): Promise<Project> {
      const payload = name?.trim() ? { rootPath, name: name.trim() } : { rootPath };
      return request("POST", "/api/projects", payload);
    },
    removeProject(projectId: string): Promise<void> {
      return request("DELETE", `/api/projects/${encodeURIComponent(projectId)}`);
    },
    listSessions(projectId: string): Promise<SessionListItem[]> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/sessions`);
    },
    createSession(projectId: string, name?: string): Promise<SessionListItem> {
      const payload = name?.trim() ? { name: name.trim() } : undefined;
      return request("POST", `/api/projects/${encodeURIComponent(projectId)}/sessions`, payload);
    },
    getSession(sessionId: string): Promise<SessionListItem> {
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}`);
    },
    openSession(sessionId: string): Promise<SessionListItem> {
      return request("POST", `/api/sessions/${encodeURIComponent(sessionId)}`);
    },
    closeSession(sessionId: string): Promise<void> {
      return request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`);
    },
    getSessionEntries(sessionId: string, since?: string): Promise<SessionEntriesResponse> {
      const suffix = buildQuery({ since });
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/entries${suffix}`);
    },
    listAssets(projectId: string, filters?: AssetQueryFilters): Promise<GeoAsset[]> {
      const suffix = buildQuery({
        taskId: filters?.taskId,
        kind: filters?.kind,
        q: filters?.q,
      });
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/assets${suffix}`);
    },
    listTasks(projectId: string, status?: string): Promise<TaskSummary[]> {
      const suffix = buildQuery({ status });
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/tasks${suffix}`);
    },
    getTask(projectId: string, taskId: string): Promise<TaskDetail> {
      return request(
        "GET",
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
      );
    },
    getModelSettings(): Promise<ModelSettingsResponse> {
      return request("GET", "/api/settings/models");
    },
    getMcpSettings(): Promise<McpStatusResponse> {
      return request("GET", "/api/settings/mcp");
    },
  };
}

export type RestApi = ReturnType<typeof createRestApi>;
export const restApi = createRestApi();

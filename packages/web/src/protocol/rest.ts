import type {
  GeoAsset,
  Plan,
  Project,
  SessionEntry,
  SessionListItem,
  SlashCommandItem,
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

export interface TreeEntry {
  name: string;
  path: string;
  type: "directory" | "file";
}

export type MemoryFile = "project.md" | "datasets.md" | "lessons.md";

export function fileUrl(projectId: string, path: string, download = false): string {
  if (path.split("/").some(segment => segment === ".." || segment === ".")) return "#";
  return `/api/files/${encodeURIComponent(projectId)}/${path.split("/").map(encodeURIComponent).join("/")}${download ? "?download" : ""}`;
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
  async function request<T>(method: string, path: string, body?: unknown, rawText = false): Promise<T> {
    const headers: Record<string, string> = {};
    const multipart = body instanceof FormData;
    if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
    const response = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers,
      body: multipart ? body : body !== undefined ? JSON.stringify(body) : undefined,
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
    return (rawText ? await response.text() : await response.json()) as T;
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
    setProjectTrust(projectId: string, trusted: boolean): Promise<Project> {
      return request("PUT", `/api/projects/${encodeURIComponent(projectId)}/trust`, { trusted });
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
    updateSession(
      sessionId: string,
      patch: { name?: string; archived?: boolean },
    ): Promise<SessionListItem> {
      return request("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, patch);
    },
    closeSession(sessionId: string): Promise<void> {
      return request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`);
    },
    deleteSession(sessionId: string): Promise<void> {
      return request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}?permanent=true`);
    },
    getSessionCommands(sessionId: string): Promise<{ commands: SlashCommandItem[] }> {
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/commands`);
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
    listDirectory(projectId: string, path: string): Promise<{ path: string; entries: TreeEntry[] }> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/tree${buildQuery({ path })}`);
    },
    uploadFile(projectId: string, file: File): Promise<{ path: string }> {
      const body = new FormData();
      body.append("file", file);
      return request("POST", `/api/projects/${encodeURIComponent(projectId)}/uploads`, body);
    },
    deleteProjectFile(projectId: string, path: string): Promise<void> {
      const encoded = path.split("/").map(encodeURIComponent).join("/");
      return request("DELETE", `/api/projects/${encodeURIComponent(projectId)}/files/${encoded}`);
    },
    readFile(projectId: string, path: string): Promise<string> {
      return request("GET", fileUrl(projectId, path), undefined, true);
    },
    getMemory(projectId: string, file: MemoryFile): Promise<{ file: string; content: string }> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/memory/${file}`);
    },
    setMemory(projectId: string, file: MemoryFile, content: string): Promise<{ file: string; content: string }> {
      return request("PUT", `/api/projects/${encodeURIComponent(projectId)}/memory/${file}`, { content });
    },
    getPermissions(): Promise<Record<string, unknown>> {
      return request("GET", "/api/settings/permissions");
    },
    setPermissions(permissions: Record<string, unknown>): Promise<Record<string, unknown>> {
      return request("PUT", "/api/settings/permissions", permissions);
    },
    setDefaultModel(provider: string, modelId: string): Promise<{ provider: string; modelId: string }> {
      return request("PUT", "/api/settings/models", { provider, modelId });
    },
    setMcpEnabled(name: string, enabled: boolean, projectId?: string): Promise<{ name: string; enabled: boolean }> {
      return request("PUT", "/api/settings/mcp", projectId ? { name, enabled, projectId } : { name, enabled });
    },
    getModelSettings(): Promise<ModelSettingsResponse> {
      return request("GET", "/api/settings/models");
    },
    getMcpSettings(projectId?: string): Promise<McpStatusResponse> {
      return request("GET", `/api/settings/mcp${buildQuery({ projectId })}`);
    },
  };
}

export type RestApi = ReturnType<typeof createRestApi>;
export const restApi = createRestApi();

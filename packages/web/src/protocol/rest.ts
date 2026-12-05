import type {
  GeoAsset,
  PermissionMode,
  Plan,
  Project,
  SessionEntry,
  SessionListItem,
  SlashCommandItem,
  ThinkingLevel,
} from "@rspi/protocol";

export type { PermissionMode, ThinkingLevel };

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

export interface McpServerConfigSummary {
  name: string;
  enabled: boolean;
  scope: "global" | "project" | "extension";
  editable: boolean;
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  description?: string;
  exposure?: string;
  timeout?: number;
  headerKeys: string[];
  envKeys: string[];
}

export interface McpConfigResponse {
  servers: McpServerConfigSummary[];
  canWriteProject: boolean;
}

export interface McpServerWritePayload {
  name?: string;
  scope?: "global" | "project";
  projectId?: string;
  transport: "http" | "stdio";
  enabled?: boolean;
  description?: string;
  exposure?: string;
  timeout?: number;
  url?: string;
  headers?: Record<string, string | null>;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | null>;
}

export interface CustomModelEntry {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelListEntry {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
}

export interface AddedProviderSummary {
  id: string;
  name: string;
  kind: "preset" | "custom";
  api?: string;
  baseUrl?: string;
  hasApiKey: boolean;
  apiKeyHint?: string;
  authHeader?: boolean;
  headerKeys: string[];
  builtinModelCount: number;
  customModels: CustomModelEntry[];
  totalModelCount: number;
}

export interface PresetProviderSummary {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  modelCount: number;
  added: boolean;
}

export interface ProviderWritePayload {
  id?: string;
  kind?: "preset" | "custom";
  name?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string;
  authHeader?: boolean;
  headers?: Record<string, string | null>;
  models?: CustomModelEntry[];
}

export interface ModelSettingsResponse {
  models: ModelListEntry[];
  providers?: AddedProviderSummary[];
  presets?: PresetProviderSummary[];
  defaultModel: { provider: string; modelId: string } | null;
  defaultThinkingLevel?: ThinkingLevel;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "directory" | "file";
}

export type MemoryFile = "project.md" | "datasets.md" | "lessons.md";

export type TiandituStyle = "img" | "vec";
export type TiandituTokenSource = "config" | "env" | "none";

export interface MapSettingsResponse {
  tiandituToken: string | null;
  tiandituTokenSource: TiandituTokenSource;
  tiandituStyle: TiandituStyle;
}

export interface MapSettingsUpdatePayload {
  tiandituToken?: string | null;
  tiandituStyle?: TiandituStyle;
}

export type ToolCatalogGroup = "pattern" | "builtin" | "geo" | "workflow" | "mcp";

export interface ToolCatalogEntry {
  id: string;
  label: string;
  group: ToolCatalogGroup;
  server?: string;
}

export interface ToolCatalogResponse {
  tools: ToolCatalogEntry[];
}

export interface AgentRolesConfig {
  vision: string | null;
}

export interface AgentSettingsResponse {
  roles: AgentRolesConfig;
  subagent: {
    maxConcurrency: number;
  };
  language: string;
  memory: {
    reflectOnSessionEnd: boolean;
  };
  appendSystemPrompt: string;
  appendSystemPromptCustomized: boolean;
}

export interface AgentSettingsUpdatePayload {
  roles?: Partial<AgentRolesConfig>;
  subagent?: {
    maxConcurrency: number;
  };
  language?: string;
  memory?: {
    reflectOnSessionEnd: boolean;
  };
  appendSystemPrompt?: string;
}

export interface SubagentRoleItem {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  maxTurns: number;
  prompt: string;
  scope: "global" | "project";
  builtin: boolean;
  customized: boolean;
  overriddenByProject: boolean;
  editable: boolean;
  deletable: boolean;
}

export interface SubagentsListResponse {
  roles: SubagentRoleItem[];
  canWriteProject: boolean;
}

export interface SubagentWritePayload {
  name?: string;
  scope: "global" | "project";
  projectId?: string;
  description: string;
  tools: string[];
  model?: string | null;
  maxTurns: number;
  prompt: string;
}

export type SkillScope = "global" | "project";
export type SkillOrigin = "managed" | "agents" | "package";

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  origin: SkillOrigin;
  enabled: boolean;
  disableModelInvocation: boolean;
  editable: boolean;
  deletable: boolean;
  toggleable: boolean;
  fileCount: number;
  shadowedByProject: boolean;
}

export interface SkillDetail extends SkillItem {
  content: string;
}

export interface SkillsListResponse {
  skills: SkillItem[];
  canWriteProject: boolean;
}

export interface SkillCreatePayload {
  name: string;
  description: string;
  content: string;
  disableModelInvocation?: boolean;
  scope: SkillScope;
  projectId?: string;
}

export interface SkillUpdatePayload {
  description: string;
  content: string;
  disableModelInvocation?: boolean;
  projectId?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

function encodeSafeRelativePath(path: string): string | null {
  if (!path || path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f]/.test(path)) {
    return null;
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.map(encodeURIComponent).join("/");
}

export function fileUrl(projectId: string, path: string, download = false): string {
  const encoded = encodeSafeRelativePath(path);
  if (!encoded) return "#";
  return `/api/files/${encodeURIComponent(projectId)}/${encoded}${download ? "?download" : ""}`;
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
  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    rawText = false,
    options?: RequestOptions,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    const multipart = body instanceof FormData;
    if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
    const response = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers,
      body: multipart ? body : body !== undefined ? JSON.stringify(body) : undefined,
      ...(options?.signal ? { signal: options.signal } : {}),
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
    listProjects(options?: RequestOptions): Promise<Project[]> {
      return request("GET", "/api/projects", undefined, false, options);
    },
    registerProject(rootPath: string, name?: string, options?: RequestOptions): Promise<Project> {
      const payload = name?.trim() ? { rootPath, name: name.trim() } : { rootPath };
      return request("POST", "/api/projects", payload, false, options);
    },
    removeProject(projectId: string, options?: RequestOptions): Promise<void> {
      return request("DELETE", `/api/projects/${encodeURIComponent(projectId)}`, undefined, false, options);
    },
    setProjectTrust(projectId: string, trusted: boolean, options?: RequestOptions): Promise<Project> {
      return request("PUT", `/api/projects/${encodeURIComponent(projectId)}/trust`, { trusted }, false, options);
    },
    listSessions(projectId: string, options?: RequestOptions): Promise<SessionListItem[]> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/sessions`, undefined, false, options);
    },
    createSession(projectId: string, name?: string, options?: RequestOptions): Promise<SessionListItem> {
      const payload = name?.trim() ? { name: name.trim() } : undefined;
      return request("POST", `/api/projects/${encodeURIComponent(projectId)}/sessions`, payload, false, options);
    },
    getSession(sessionId: string, options?: RequestOptions): Promise<SessionListItem> {
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}`, undefined, false, options);
    },
    openSession(sessionId: string, options?: RequestOptions): Promise<SessionListItem> {
      return request("POST", `/api/sessions/${encodeURIComponent(sessionId)}`, undefined, false, options);
    },
    updateSession(
      sessionId: string,
      patch: { name?: string; archived?: boolean },
      options?: RequestOptions,
    ): Promise<SessionListItem> {
      return request("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, patch, false, options);
    },
    closeSession(sessionId: string, options?: RequestOptions): Promise<void> {
      return request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`, undefined, false, options);
    },
    deleteSession(sessionId: string, options?: RequestOptions): Promise<void> {
      return request("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}?permanent=true`, undefined, false, options);
    },
    getSessionCommands(sessionId: string, options?: RequestOptions): Promise<{ commands: SlashCommandItem[] }> {
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/commands`, undefined, false, options);
    },
    getSessionEntries(sessionId: string, since?: string, options?: RequestOptions): Promise<SessionEntriesResponse> {
      const suffix = buildQuery({ since });
      return request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/entries${suffix}`, undefined, false, options);
    },
    listAssets(projectId: string, filters?: AssetQueryFilters, options?: RequestOptions): Promise<GeoAsset[]> {
      const suffix = buildQuery({
        taskId: filters?.taskId,
        kind: filters?.kind,
        q: filters?.q,
      });
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/assets${suffix}`, undefined, false, options);
    },
    listTasks(projectId: string, status?: string, options?: RequestOptions): Promise<TaskSummary[]> {
      const suffix = buildQuery({ status });
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/tasks${suffix}`, undefined, false, options);
    },
    getTask(projectId: string, taskId: string, options?: RequestOptions): Promise<TaskDetail> {
      return request(
        "GET",
        `/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
        undefined,
        false,
        options,
      );
    },
    listDirectory(projectId: string, path: string, options?: RequestOptions): Promise<{ path: string; entries: TreeEntry[] }> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/tree${buildQuery({ path })}`, undefined, false, options);
    },
    uploadFile(
      projectId: string,
      file: File,
      options?: { autoRename?: boolean; signal?: AbortSignal },
    ): Promise<{ path: string }> {
      const body = new FormData();
      body.append("file", file);
      const query = options?.autoRename ? "?rename=true" : "";
      return request("POST", `/api/projects/${encodeURIComponent(projectId)}/uploads${query}`, body, false, options);
    },
    deleteProjectFile(projectId: string, path: string, options?: RequestOptions): Promise<void> {
      const encoded = encodeSafeRelativePath(path);
      if (!encoded) return Promise.reject(new ApiError(400, "无效的文件路径"));
      return request("DELETE", `/api/projects/${encodeURIComponent(projectId)}/files/${encoded}`, undefined, false, options);
    },
    readFile(projectId: string, path: string, options?: RequestOptions): Promise<string> {
      const encoded = encodeSafeRelativePath(path);
      if (!encoded) return Promise.reject(new ApiError(400, "无效的文件路径"));
      return request("GET", `/api/files/${encodeURIComponent(projectId)}/${encoded}`, undefined, true, options);
    },
    getMemory(projectId: string, file: MemoryFile, options?: RequestOptions): Promise<{ file: string; content: string }> {
      return request("GET", `/api/projects/${encodeURIComponent(projectId)}/memory/${file}`, undefined, false, options);
    },
    setMemory(
      projectId: string,
      file: MemoryFile,
      content: string,
      options?: RequestOptions,
    ): Promise<{ file: string; content: string }> {
      return request("PUT", `/api/projects/${encodeURIComponent(projectId)}/memory/${file}`, { content }, false, options);
    },
    getPermissions(options?: RequestOptions): Promise<Record<string, unknown>> {
      return request("GET", "/api/settings/permissions", undefined, false, options);
    },
    setPermissions(permissions: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>> {
      return request("PUT", "/api/settings/permissions", permissions, false, options);
    },
    getMapSettings(options?: RequestOptions): Promise<MapSettingsResponse> {
      return request("GET", "/api/settings/map", undefined, false, options);
    },
    setMapSettings(payload: MapSettingsUpdatePayload, options?: RequestOptions): Promise<MapSettingsResponse> {
      return request("PUT", "/api/settings/map", payload, false, options);
    },
    setDefaultModel(
      provider: string,
      modelId: string,
      thinkingLevel?: ThinkingLevel,
      options?: RequestOptions,
    ): Promise<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }> {
      return request(
        "PUT",
        "/api/settings/models",
        thinkingLevel !== undefined ? { provider, modelId, thinkingLevel } : { provider, modelId },
        false,
        options,
      );
    },
    setDefaultThinkingLevel(
      thinkingLevel: ThinkingLevel,
      options?: RequestOptions,
    ): Promise<{ thinkingLevel: ThinkingLevel }> {
      return request("PUT", "/api/settings/models", { thinkingLevel }, false, options);
    },
    createModelProvider(input: ProviderWritePayload, options?: RequestOptions): Promise<ModelSettingsResponse> {
      return request("POST", "/api/settings/models/providers", input, false, options);
    },
    updateModelProvider(id: string, input: ProviderWritePayload, options?: RequestOptions): Promise<ModelSettingsResponse> {
      return request("PUT", `/api/settings/models/providers/${encodeURIComponent(id)}`, input, false, options);
    },
    deleteModelProvider(id: string, options?: RequestOptions): Promise<ModelSettingsResponse> {
      return request("DELETE", `/api/settings/models/providers/${encodeURIComponent(id)}`, undefined, false, options);
    },
    discoverProviderModels(
      input: {
        baseUrl: string;
        api?: string;
        apiKey?: string;
        providerId?: string;
        headers?: Record<string, string | null>;
      },
      options?: RequestOptions,
    ): Promise<{ models: CustomModelEntry[] }> {
      return request("POST", "/api/settings/models/providers/discover", input, false, options);
    },
    setMcpEnabled(
      name: string,
      enabled: boolean,
      projectId?: string,
      options?: RequestOptions,
    ): Promise<{ name: string; enabled: boolean }> {
      return request("PUT", "/api/settings/mcp", projectId ? { name, enabled, projectId } : { name, enabled }, false, options);
    },
    getMcpConfig(projectId?: string, options?: RequestOptions): Promise<McpConfigResponse> {
      return request("GET", `/api/settings/mcp/config${buildQuery({ projectId })}`, undefined, false, options);
    },
    createMcpServer(
      input: McpServerWritePayload,
      options?: RequestOptions,
    ): Promise<{ name: string; scope: "global" | "project" }> {
      return request("POST", "/api/settings/mcp/servers", input, false, options);
    },
    updateMcpServer(
      name: string,
      input: Omit<McpServerWritePayload, "name" | "scope">,
      options?: RequestOptions,
    ): Promise<{ name: string; scope: "global" | "project" }> {
      return request("PUT", `/api/settings/mcp/servers/${encodeURIComponent(name)}`, input, false, options);
    },
    deleteMcpServer(name: string, projectId?: string, options?: RequestOptions): Promise<void> {
      return request("DELETE", `/api/settings/mcp/servers/${encodeURIComponent(name)}${buildQuery({ projectId })}`, undefined, false, options);
    },
    getModelSettings(options?: RequestOptions): Promise<ModelSettingsResponse> {
      return request("GET", "/api/settings/models", undefined, false, options);
    },
    getMcpSettings(projectId?: string, options?: RequestOptions): Promise<McpStatusResponse> {
      return request("GET", `/api/settings/mcp${buildQuery({ projectId })}`, undefined, false, options);
    },
    getToolCatalog(projectId?: string, options?: RequestOptions): Promise<ToolCatalogResponse> {
      return request("GET", `/api/settings/tools${buildQuery({ projectId })}`, undefined, false, options);
    },
    getAgentSettings(options?: RequestOptions): Promise<AgentSettingsResponse> {
      return request("GET", "/api/settings/agent", undefined, false, options);
    },
    updateAgentSettings(payload: AgentSettingsUpdatePayload, options?: RequestOptions): Promise<AgentSettingsResponse> {
      return request("PUT", "/api/settings/agent", payload, false, options);
    },
    resetAppendSystemPrompt(options?: RequestOptions): Promise<AgentSettingsResponse> {
      return request("POST", "/api/settings/agent/prompt/reset", undefined, false, options);
    },
    listSubagents(projectId?: string, options?: RequestOptions): Promise<SubagentsListResponse> {
      return request("GET", `/api/settings/subagents${buildQuery({ projectId })}`, undefined, false, options);
    },
    createSubagent(payload: SubagentWritePayload, options?: RequestOptions): Promise<SubagentRoleItem> {
      return request("POST", "/api/settings/subagents", payload, false, options);
    },
    updateSubagent(
      name: string,
      payload: Omit<SubagentWritePayload, "name">,
      options?: RequestOptions,
    ): Promise<SubagentRoleItem> {
      return request("PUT", `/api/settings/subagents/${encodeURIComponent(name)}`, payload, false, options);
    },
    deleteSubagent(
      name: string,
      scope: "global" | "project",
      projectId?: string,
      options?: RequestOptions,
    ): Promise<void> {
      return request(
        "DELETE",
        `/api/settings/subagents/${encodeURIComponent(name)}${buildQuery({ scope, projectId })}`,
        undefined,
        false,
        options,
      );
    },
    resetSubagent(name: string, options?: RequestOptions): Promise<SubagentRoleItem> {
      return request("POST", `/api/settings/subagents/${encodeURIComponent(name)}/reset`, undefined, false, options);
    },
    listSkills(projectId?: string, options?: RequestOptions): Promise<SkillsListResponse> {
      return request("GET", `/api/settings/skills${buildQuery({ projectId })}`, undefined, false, options);
    },
    getSkill(id: string, projectId?: string, options?: RequestOptions): Promise<SkillDetail> {
      return request("GET", `/api/settings/skills/${encodeURIComponent(id)}${buildQuery({ projectId })}`, undefined, false, options);
    },
    createSkill(payload: SkillCreatePayload, options?: RequestOptions): Promise<SkillItem> {
      return request("POST", "/api/settings/skills", payload, false, options);
    },
    updateSkill(id: string, payload: SkillUpdatePayload, options?: RequestOptions): Promise<SkillDetail> {
      return request("PUT", `/api/settings/skills/${encodeURIComponent(id)}`, payload, false, options);
    },
    setSkillEnabled(
      id: string,
      enabled: boolean,
      projectId?: string,
      options?: RequestOptions,
    ): Promise<{ id: string; enabled: boolean }> {
      return request(
        "PUT",
        `/api/settings/skills/${encodeURIComponent(id)}/enabled`,
        projectId ? { enabled, projectId } : { enabled },
        false,
        options,
      );
    },
    deleteSkill(id: string, projectId?: string, options?: RequestOptions): Promise<void> {
      return request("DELETE", `/api/settings/skills/${encodeURIComponent(id)}${buildQuery({ projectId })}`, undefined, false, options);
    },
    importSkill(body: FormData, options?: RequestOptions): Promise<SkillItem> {
      return request("POST", "/api/settings/skills/import", body, false, options);
    },
  };
}

export type RestApi = ReturnType<typeof createRestApi>;
export const restApi = createRestApi();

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
    uploadFile(projectId: string, file: File, options?: { autoRename?: boolean }): Promise<{ path: string }> {
      const body = new FormData();
      body.append("file", file);
      const query = options?.autoRename ? "?rename=true" : "";
      return request("POST", `/api/projects/${encodeURIComponent(projectId)}/uploads${query}`, body);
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
    getMapSettings(): Promise<MapSettingsResponse> {
      return request("GET", "/api/settings/map");
    },
    setMapSettings(payload: MapSettingsUpdatePayload): Promise<MapSettingsResponse> {
      return request("PUT", "/api/settings/map", payload);
    },
    setDefaultModel(
      provider: string,
      modelId: string,
      thinkingLevel?: ThinkingLevel,
    ): Promise<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }> {
      return request(
        "PUT",
        "/api/settings/models",
        thinkingLevel !== undefined ? { provider, modelId, thinkingLevel } : { provider, modelId },
      );
    },
    setDefaultThinkingLevel(thinkingLevel: ThinkingLevel): Promise<{ thinkingLevel: ThinkingLevel }> {
      return request("PUT", "/api/settings/models", { thinkingLevel });
    },
    createModelProvider(input: ProviderWritePayload): Promise<ModelSettingsResponse> {
      return request("POST", "/api/settings/models/providers", input);
    },
    updateModelProvider(id: string, input: ProviderWritePayload): Promise<ModelSettingsResponse> {
      return request("PUT", `/api/settings/models/providers/${encodeURIComponent(id)}`, input);
    },
    deleteModelProvider(id: string): Promise<ModelSettingsResponse> {
      return request("DELETE", `/api/settings/models/providers/${encodeURIComponent(id)}`);
    },
    discoverProviderModels(input: {
      baseUrl: string;
      api?: string;
      apiKey?: string;
      providerId?: string;
      headers?: Record<string, string | null>;
    }): Promise<{ models: CustomModelEntry[] }> {
      return request("POST", "/api/settings/models/providers/discover", input);
    },
    setMcpEnabled(name: string, enabled: boolean, projectId?: string): Promise<{ name: string; enabled: boolean }> {
      return request("PUT", "/api/settings/mcp", projectId ? { name, enabled, projectId } : { name, enabled });
    },
    getMcpConfig(projectId?: string): Promise<McpConfigResponse> {
      return request("GET", `/api/settings/mcp/config${buildQuery({ projectId })}`);
    },
    createMcpServer(input: McpServerWritePayload): Promise<{ name: string; scope: "global" | "project" }> {
      return request("POST", "/api/settings/mcp/servers", input);
    },
    updateMcpServer(
      name: string,
      input: Omit<McpServerWritePayload, "name" | "scope">,
    ): Promise<{ name: string; scope: "global" | "project" }> {
      return request("PUT", `/api/settings/mcp/servers/${encodeURIComponent(name)}`, input);
    },
    deleteMcpServer(name: string, projectId?: string): Promise<void> {
      return request("DELETE", `/api/settings/mcp/servers/${encodeURIComponent(name)}${buildQuery({ projectId })}`);
    },
    getModelSettings(): Promise<ModelSettingsResponse> {
      return request("GET", "/api/settings/models");
    },
    getMcpSettings(projectId?: string): Promise<McpStatusResponse> {
      return request("GET", `/api/settings/mcp${buildQuery({ projectId })}`);
    },
    getToolCatalog(projectId?: string): Promise<ToolCatalogResponse> {
      return request("GET", `/api/settings/tools${buildQuery({ projectId })}`);
    },
    getAgentSettings(): Promise<AgentSettingsResponse> {
      return request("GET", "/api/settings/agent");
    },
    updateAgentSettings(payload: AgentSettingsUpdatePayload): Promise<AgentSettingsResponse> {
      return request("PUT", "/api/settings/agent", payload);
    },
    resetAppendSystemPrompt(): Promise<AgentSettingsResponse> {
      return request("POST", "/api/settings/agent/prompt/reset");
    },
    listSubagents(projectId?: string): Promise<SubagentsListResponse> {
      return request("GET", `/api/settings/subagents${buildQuery({ projectId })}`);
    },
    createSubagent(payload: SubagentWritePayload): Promise<SubagentRoleItem> {
      return request("POST", "/api/settings/subagents", payload);
    },
    updateSubagent(name: string, payload: Omit<SubagentWritePayload, "name">): Promise<SubagentRoleItem> {
      return request("PUT", `/api/settings/subagents/${encodeURIComponent(name)}`, payload);
    },
    deleteSubagent(name: string, scope: "global" | "project", projectId?: string): Promise<void> {
      return request(
        "DELETE",
        `/api/settings/subagents/${encodeURIComponent(name)}${buildQuery({ scope, projectId })}`,
      );
    },
    resetSubagent(name: string): Promise<SubagentRoleItem> {
      return request("POST", `/api/settings/subagents/${encodeURIComponent(name)}/reset`);
    },
    listSkills(projectId?: string): Promise<SkillsListResponse> {
      return request("GET", `/api/settings/skills${buildQuery({ projectId })}`);
    },
    getSkill(id: string, projectId?: string): Promise<SkillDetail> {
      return request("GET", `/api/settings/skills/${encodeURIComponent(id)}${buildQuery({ projectId })}`);
    },
    createSkill(payload: SkillCreatePayload): Promise<SkillItem> {
      return request("POST", "/api/settings/skills", payload);
    },
    updateSkill(id: string, payload: SkillUpdatePayload): Promise<SkillDetail> {
      return request("PUT", `/api/settings/skills/${encodeURIComponent(id)}`, payload);
    },
    setSkillEnabled(id: string, enabled: boolean, projectId?: string): Promise<{ id: string; enabled: boolean }> {
      return request(
        "PUT",
        `/api/settings/skills/${encodeURIComponent(id)}/enabled`,
        projectId ? { enabled, projectId } : { enabled },
      );
    },
    deleteSkill(id: string, projectId?: string): Promise<void> {
      return request("DELETE", `/api/settings/skills/${encodeURIComponent(id)}${buildQuery({ projectId })}`);
    },
    importSkill(body: FormData): Promise<SkillItem> {
      return request("POST", "/api/settings/skills/import", body);
    },
  };
}

export type RestApi = ReturnType<typeof createRestApi>;
export const restApi = createRestApi();

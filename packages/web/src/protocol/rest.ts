import type {
  PermissionMode, Plan, Project, SessionEntry, SessionListItem, SlashCommandItem, ThinkingLevel,
} from "@rspi/protocol";

export type { PermissionMode, ThinkingLevel };

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export interface SessionEntriesResponse { entries: SessionEntry[]; leafId: string | null; }
export interface TaskSummary { taskId: string; goal: string; status: string; }
export interface TaskDetail extends TaskSummary { plan: Plan | null; manifest: unknown | null; }
export interface McpStatusResponse {
  servers: Array<{ name: string; enabled: boolean; state: string; tools: string[] }>;
  errorCount: number;
}
export interface McpServerConfigSummary {
  name: string; enabled: boolean; scope: "global" | "project" | "extension"; editable: boolean;
  transport: "http" | "stdio"; url?: string; command?: string; args?: string[]; cwd?: string;
  description?: string; exposure?: string; timeout?: number; headerKeys: string[]; envKeys: string[];
}
export interface McpConfigResponse { servers: McpServerConfigSummary[]; canWriteProject: boolean; }
export interface McpServerWritePayload {
  name?: string; scope?: "global" | "project"; projectId?: string; transport: "http" | "stdio";
  enabled?: boolean; description?: string; exposure?: string; timeout?: number; url?: string;
  headers?: Record<string, string | null>; command?: string; args?: string[]; cwd?: string;
  env?: Record<string, string | null>;
}
export interface CustomModelEntry {
  id: string; name?: string; api?: string; reasoning?: boolean;
  input?: ("text" | "image")[]; contextWindow?: number; maxTokens?: number;
}
export interface ModelListEntry extends Omit<CustomModelEntry, "name" | "api"> {
  provider: string; name: string; thinkingLevels?: ThinkingLevel[];
}
export interface AddedProviderSummary {
  id: string; name: string; kind: "preset" | "custom"; api?: string; baseUrl?: string;
  hasApiKey: boolean; apiKeyHint?: string; authHeader?: boolean; headerKeys: string[];
  builtinModelCount: number; customModels: CustomModelEntry[]; totalModelCount: number;
}
export interface PresetProviderSummary {
  id: string; name: string; api?: string; baseUrl?: string; modelCount: number; added: boolean;
}
export interface ProviderWritePayload {
  id?: string; kind?: "preset" | "custom"; name?: string; api?: string; baseUrl?: string;
  apiKey?: string; authHeader?: boolean; headers?: Record<string, string | null>; models?: CustomModelEntry[];
}
export interface ModelSettingsResponse {
  models: ModelListEntry[]; providers?: AddedProviderSummary[]; presets?: PresetProviderSummary[];
  defaultModel: { provider: string; modelId: string } | null; defaultThinkingLevel?: ThinkingLevel;
}
export interface TreeEntry { name: string; path: string; type: "directory" | "file"; }
export type MemoryFile = "project.md" | "datasets.md" | "lessons.md";
export type TiandituStyle = "img" | "vec";
export type TiandituTokenSource = "config" | "env" | "none";
export interface MapSettingsResponse {
  tiandituToken: string | null; tiandituTokenSource: TiandituTokenSource; tiandituStyle: TiandituStyle;
}
export interface MapSettingsUpdatePayload { tiandituToken?: string | null; tiandituStyle?: TiandituStyle; }
export type ToolCatalogGroup = "pattern" | "builtin" | "geo" | "workflow" | "mcp";
export interface ToolCatalogEntry { id: string; label: string; group: ToolCatalogGroup; server?: string; }
export interface ToolCatalogResponse { tools: ToolCatalogEntry[]; }
export interface AgentRolesConfig { vision: string | null; }
export interface AgentSettingsResponse {
  roles: AgentRolesConfig; subagent: { maxConcurrency: number }; language: string;
  memory: { reflectOnSessionEnd: boolean }; systemPrompt: string; systemPromptCustomized: boolean;
}
export interface AgentSettingsUpdatePayload {
  roles?: Partial<AgentRolesConfig>; subagent?: { maxConcurrency: number }; language?: string;
  memory?: { reflectOnSessionEnd: boolean }; systemPrompt?: string;
}
export interface SubagentRoleItem {
  name: string; description: string; tools: string[]; model?: string; maxTurns: number; prompt: string;
  scope: "global" | "project"; builtin: boolean; customized: boolean; overriddenByProject: boolean;
  editable: boolean; deletable: boolean;
}
export interface SubagentsListResponse { roles: SubagentRoleItem[]; canWriteProject: boolean; }
export interface SubagentWritePayload {
  name?: string; scope: "global" | "project"; projectId?: string; description: string;
  tools: string[]; model?: string | null; maxTurns: number; prompt: string;
}
export type SkillScope = "global" | "project";
export type SkillOrigin = "managed" | "agents" | "package";
export interface SkillItem {
  id: string; name: string; description: string; scope: SkillScope; origin: SkillOrigin;
  enabled: boolean; disableModelInvocation: boolean; editable: boolean; deletable: boolean;
  toggleable: boolean; fileCount: number; shadowedByProject: boolean;
}
export interface SkillDetail extends SkillItem { content: string; }
export interface SkillsListResponse { skills: SkillItem[]; canWriteProject: boolean; }
export interface SkillUpdatePayload {
  description: string; content: string; disableModelInvocation?: boolean; projectId?: string;
}
export interface SkillCreatePayload extends SkillUpdatePayload { name: string; scope: SkillScope; }
export interface RequestOptions { signal?: AbortSignal; }
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const enc = encodeURIComponent;

function encodeSafeRelativePath(path: string): string | null {
  if (!path || path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f]/.test(path)) return null;
  const segments = path.split("/");
  return segments.some((s) => !s || s === "." || s === "..") ? null : segments.map(enc).join("/");
}

export function fileUrl(projectId: string, path: string, download = false): string {
  const encoded = encodeSafeRelativePath(path);
  return encoded ? `/api/files/${enc(projectId)}/${encoded}${download ? "?download" : ""}` : "#";
}

function buildQuery(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) query.set(k, v);
  const s = query.toString();
  return s ? `?${s}` : "";
}

export function createRestApi(fetchImpl: FetchLike = globalThis.fetch.bind(globalThis)) {
  async function req<T>(method: string, path: string, body?: unknown, options?: RequestOptions, rawText = false): Promise<T> {
    const multipart = body instanceof FormData;
    const headers: Record<string, string> = body !== undefined && !multipart ? { "Content-Type": "application/json" } : {};
    const res = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers,
      body: multipart ? body : body !== undefined ? JSON.stringify(body) : undefined,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!res.ok) {
      let msg = `请求失败 (${res.status})`;
      try {
        const parsed = (await res.json()) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error.trim()) msg = parsed.error;
      } catch { /* 非 JSON 错误体保留默认状态文案 */ }
      throw new ApiError(res.status, msg);
    }
    if (res.status === 204) return undefined as T;
    return (rawText ? await res.text() : await res.json()) as T;
  }

  const get = <T>(p: string, o?: RequestOptions) => req<T>("GET", p, undefined, o);
  const post = <T>(p: string, b?: unknown, o?: RequestOptions) => req<T>("POST", p, b, o);
  const put = <T>(p: string, b?: unknown, o?: RequestOptions) => req<T>("PUT", p, b, o);
  const del = <T = void>(p: string, o?: RequestOptions) => req<T>("DELETE", p, undefined, o);

  return {
    listProjects: (o?: RequestOptions) => get<Project[]>("/api/projects", o),
    registerProject: (rootPath: string, name?: string, o?: RequestOptions) =>
      post<Project>("/api/projects", name?.trim() ? { rootPath, name: name.trim() } : { rootPath }, o),
    removeProject: (pid: string, o?: RequestOptions) => del(`/api/projects/${enc(pid)}`, o),
    setProjectTrust: (pid: string, trusted: boolean, o?: RequestOptions) => put<Project>(`/api/projects/${enc(pid)}/trust`, { trusted }, o),
    listSessions: (pid: string, o?: RequestOptions) => get<SessionListItem[]>(`/api/projects/${enc(pid)}/sessions`, o),
    createSession: (pid: string, name?: string, o?: RequestOptions) =>
      post<SessionListItem>(`/api/projects/${enc(pid)}/sessions`, name?.trim() ? { name: name.trim() } : undefined, o),
    getSession: (sid: string, o?: RequestOptions) => get<SessionListItem>(`/api/sessions/${enc(sid)}`, o),
    openSession: (sid: string, o?: RequestOptions) => post<SessionListItem>(`/api/sessions/${enc(sid)}`, undefined, o),
    updateSession: (sid: string, patch: { name?: string; archived?: boolean }, o?: RequestOptions) =>
      req<SessionListItem>("PATCH", `/api/sessions/${enc(sid)}`, patch, o),
    closeSession: (sid: string, o?: RequestOptions) => del(`/api/sessions/${enc(sid)}`, o),
    deleteSession: (sid: string, o?: RequestOptions) => del(`/api/sessions/${enc(sid)}?permanent=true`, o),
    getSessionCommands: (sid: string, o?: RequestOptions) => get<{ commands: SlashCommandItem[] }>(`/api/sessions/${enc(sid)}/commands`, o),
    getSessionEntries: (sid: string, since?: string, o?: RequestOptions) =>
      get<SessionEntriesResponse>(`/api/sessions/${enc(sid)}/entries${buildQuery({ since })}`, o),
    listTasks: (pid: string, status?: string, o?: RequestOptions) =>
      get<TaskSummary[]>(`/api/projects/${enc(pid)}/tasks${buildQuery({ status })}`, o),
    getTask: (pid: string, tid: string, o?: RequestOptions) => get<TaskDetail>(`/api/projects/${enc(pid)}/tasks/${enc(tid)}`, o),
    listDirectory: (pid: string, path: string, o?: RequestOptions) =>
      get<{ path: string; entries: TreeEntry[] }>(`/api/projects/${enc(pid)}/tree${buildQuery({ path })}`, o),
    uploadFile(pid: string, file: File, o?: { autoRename?: boolean; signal?: AbortSignal }) {
      const body = new FormData();
      body.append("file", file);
      return post<{ path: string }>(`/api/projects/${enc(pid)}/uploads${o?.autoRename ? "?rename=true" : ""}`, body, o);
    },
    deleteProjectFile(pid: string, path: string, o?: RequestOptions): Promise<void> {
      const encoded = encodeSafeRelativePath(path);
      return encoded ? del(`/api/projects/${enc(pid)}/files/${encoded}`, o) : Promise.reject(new ApiError(400, "无效的文件路径"));
    },
    readFile(pid: string, path: string, o?: RequestOptions): Promise<string> {
      const encoded = encodeSafeRelativePath(path);
      return encoded ? req<string>("GET", `/api/files/${enc(pid)}/${encoded}`, undefined, o, true) : Promise.reject(new ApiError(400, "无效的文件路径"));
    },
    getMemory: (pid: string, file: MemoryFile, o?: RequestOptions) => get<{ file: string; content: string }>(`/api/projects/${enc(pid)}/memory/${file}`, o),
    setMemory: (pid: string, file: MemoryFile, content: string, o?: RequestOptions) =>
      put<{ file: string; content: string }>(`/api/projects/${enc(pid)}/memory/${file}`, { content }, o),
    getPermissions: (o?: RequestOptions) => get<Record<string, unknown>>("/api/settings/permissions", o),
    setPermissions: (permissions: Record<string, unknown>, o?: RequestOptions) => put<Record<string, unknown>>("/api/settings/permissions", permissions, o),
    getMapSettings: (o?: RequestOptions) => get<MapSettingsResponse>("/api/settings/map", o),
    setMapSettings: (payload: MapSettingsUpdatePayload, o?: RequestOptions) => put<MapSettingsResponse>("/api/settings/map", payload, o),
    setDefaultModel: (provider: string, modelId: string, thinkingLevel?: ThinkingLevel, o?: RequestOptions) =>
      put<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }>(
        "/api/settings/models", thinkingLevel !== undefined ? { provider, modelId, thinkingLevel } : { provider, modelId }, o,
      ),
    setDefaultThinkingLevel: (thinkingLevel: ThinkingLevel, o?: RequestOptions) =>
      put<{ thinkingLevel: ThinkingLevel }>("/api/settings/models", { thinkingLevel }, o),
    createModelProvider: (input: ProviderWritePayload, o?: RequestOptions) => post<ModelSettingsResponse>("/api/settings/models/providers", input, o),
    updateModelProvider: (id: string, input: ProviderWritePayload, o?: RequestOptions) =>
      put<ModelSettingsResponse>(`/api/settings/models/providers/${enc(id)}`, input, o),
    deleteModelProvider: (id: string, o?: RequestOptions) => del<ModelSettingsResponse>(`/api/settings/models/providers/${enc(id)}`, o),
    discoverProviderModels: (
      input: { baseUrl: string; api?: string; apiKey?: string; providerId?: string; headers?: Record<string, string | null> },
      o?: RequestOptions,
    ) => post<{ models: CustomModelEntry[] }>("/api/settings/models/providers/discover", input, o),
    setMcpEnabled: (name: string, enabled: boolean, projectId?: string, o?: RequestOptions) =>
      put<{ name: string; enabled: boolean }>("/api/settings/mcp", projectId ? { name, enabled, projectId } : { name, enabled }, o),
    getMcpConfig: (projectId?: string, o?: RequestOptions) => get<McpConfigResponse>(`/api/settings/mcp/config${buildQuery({ projectId })}`, o),
    createMcpServer: (input: McpServerWritePayload, o?: RequestOptions) => post<{ name: string; scope: "global" | "project" }>("/api/settings/mcp/servers", input, o),
    updateMcpServer: (name: string, input: Omit<McpServerWritePayload, "name" | "scope">, o?: RequestOptions) =>
      put<{ name: string; scope: "global" | "project" }>(`/api/settings/mcp/servers/${enc(name)}`, input, o),
    deleteMcpServer: (name: string, projectId?: string, o?: RequestOptions) =>
      del(`/api/settings/mcp/servers/${enc(name)}${buildQuery({ projectId })}`, o),
    getModelSettings: (o?: RequestOptions) => get<ModelSettingsResponse>("/api/settings/models", o),
    getMcpSettings: (projectId?: string, o?: RequestOptions) => get<McpStatusResponse>(`/api/settings/mcp${buildQuery({ projectId })}`, o),
    getToolCatalog: (projectId?: string, o?: RequestOptions) => get<ToolCatalogResponse>(`/api/settings/tools${buildQuery({ projectId })}`, o),
    getAgentSettings: (o?: RequestOptions) => get<AgentSettingsResponse>("/api/settings/agent", o),
    updateAgentSettings: (payload: AgentSettingsUpdatePayload, o?: RequestOptions) => put<AgentSettingsResponse>("/api/settings/agent", payload, o),
    resetSystemPrompt: (o?: RequestOptions) => post<AgentSettingsResponse>("/api/settings/agent/prompt/reset", undefined, o),
    listSubagents: (projectId?: string, o?: RequestOptions) => get<SubagentsListResponse>(`/api/settings/subagents${buildQuery({ projectId })}`, o),
    createSubagent: (payload: SubagentWritePayload, o?: RequestOptions) => post<SubagentRoleItem>("/api/settings/subagents", payload, o),
    updateSubagent: (name: string, payload: Omit<SubagentWritePayload, "name">, o?: RequestOptions) =>
      put<SubagentRoleItem>(`/api/settings/subagents/${enc(name)}`, payload, o),
    deleteSubagent: (name: string, scope: "global" | "project", projectId?: string, o?: RequestOptions) =>
      del(`/api/settings/subagents/${enc(name)}${buildQuery({ scope, projectId })}`, o),
    resetSubagent: (name: string, o?: RequestOptions) => post<SubagentRoleItem>(`/api/settings/subagents/${enc(name)}/reset`, undefined, o),
    listSkills: (projectId?: string, o?: RequestOptions) => get<SkillsListResponse>(`/api/settings/skills${buildQuery({ projectId })}`, o),
    getSkill: (id: string, projectId?: string, o?: RequestOptions) => get<SkillDetail>(`/api/settings/skills/${enc(id)}${buildQuery({ projectId })}`, o),
    createSkill: (payload: SkillCreatePayload, o?: RequestOptions) => post<SkillItem>("/api/settings/skills", payload, o),
    updateSkill: (id: string, payload: SkillUpdatePayload, o?: RequestOptions) => put<SkillDetail>(`/api/settings/skills/${enc(id)}`, payload, o),
    setSkillEnabled: (id: string, enabled: boolean, projectId?: string, o?: RequestOptions) =>
      put<{ id: string; enabled: boolean }>(`/api/settings/skills/${enc(id)}/enabled`, projectId ? { enabled, projectId } : { enabled }, o),
    deleteSkill: (id: string, projectId?: string, o?: RequestOptions) => del(`/api/settings/skills/${enc(id)}${buildQuery({ projectId })}`, o),
    importSkill: (body: FormData, o?: RequestOptions) => post<SkillItem>("/api/settings/skills/import", body, o),
  };
}

export type RestApi = ReturnType<typeof createRestApi>;
export const restApi = createRestApi();

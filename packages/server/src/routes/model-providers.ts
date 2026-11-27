import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ThinkingLevel } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { readJson, updateJson } from "./json-store.js";
import { openAuthStorage } from "./pi-mcp.js";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const ALLOWED_PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;

const FEATURED_PRESET_ORDER = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "qwen-token-plan-cn",
  "qwen-token-plan",
  "moonshotai-cn",
  "moonshotai",
  "minimax-cn",
  "minimax",
  "xai",
  "groq",
  "mistral",
  "nvidia",
  "together",
  "fireworks",
  "huggingface",
];

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PROVIDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const NO_KEY_SENTINEL = "not-needed";

export interface CustomModelEntry {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

interface RawProviderConfig {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: CustomModelEntry[];
  [key: string]: unknown;
}

interface RawModelsFile {
  providers?: Record<string, RawProviderConfig>;
  [key: string]: unknown;
}

export interface ModelListEntry {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: ("text" | "image")[];
  reasoning?: boolean;
  thinkingLevels: ThinkingLevel[];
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

export interface ModelSettingsPayload {
  models: ModelListEntry[];
  providers: AddedProviderSummary[];
  presets: PresetProviderSummary[];
  defaultModel: { provider: string; modelId: string } | null;
  defaultThinkingLevel: ThinkingLevel;
}

export interface ProviderWriteInput {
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

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function validateProviderId(id: unknown): string {
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id) || RESERVED_KEYS.has(id)) {
    throw new HTTPException(400, { message: "提供商标识无效，仅支持字母、数字及 . _ -" });
  }
  return id;
}

function validateHttpUrl(value: unknown, field = "接口地址"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HTTPException(400, { message: `请提供有效的${field}` });
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HTTPException(400, { message: `${field}格式无效` });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HTTPException(400, { message: `${field}仅支持 http 或 https` });
  }
  return value.trim();
}

function maskSecret(raw: string | undefined): string | undefined {
  if (!raw || raw === NO_KEY_SENTINEL) return undefined;
  if (/^\$[A-Z_][A-Z0-9_]*$/.test(raw)) return raw;
  if (raw.length >= 12) return `${raw.slice(0, 3)}••••${raw.slice(-3)}`;
  return "••••••";
}

function thinkingLevelsForModel(model: {
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
}): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  if (model.thinkingLevelMap) {
    const mapped = THINKING_LEVELS.filter(
      (level) => level === "off" || (model.thinkingLevelMap![level] !== undefined && model.thinkingLevelMap![level] !== null),
    );
    if (mapped.length > 1) return mapped;
  }
  return ["off", "minimal", "low", "medium", "high", "xhigh"];
}

function normalizeCustomModels(raw: unknown): CustomModelEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HTTPException(400, { message: "模型列表格式无效" });
  const seen = new Set<string>();
  const result: CustomModelEntry[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id.trim()) {
      throw new HTTPException(400, { message: "每个模型都必须提供有效的模型 ID" });
    }
    const id = item.id.trim();
    if (seen.has(id)) throw new HTTPException(400, { message: `模型 ID 重复：${id}` });
    seen.add(id);
    const entry: CustomModelEntry = { id };
    if (typeof item.name === "string" && item.name.trim()) entry.name = item.name.trim();
    if (typeof item.api === "string" && item.api.trim()) {
      if (!(ALLOWED_PROVIDER_APIS as readonly string[]).includes(item.api.trim())) {
        throw new HTTPException(400, { message: `不支持的接口协议：${item.api}` });
      }
      entry.api = item.api.trim();
    }
    if (typeof item.reasoning === "boolean") entry.reasoning = item.reasoning;
    if (Array.isArray(item.input)) {
      const modalities = item.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
      if (modalities.length > 0) entry.input = [...new Set(modalities)];
    }
    if (item.contextWindow !== undefined) {
      if (typeof item.contextWindow !== "number" || !Number.isFinite(item.contextWindow) || item.contextWindow <= 0) {
        throw new HTTPException(400, { message: `模型 ${id} 的上下文窗口必须为正数` });
      }
      entry.contextWindow = Math.round(item.contextWindow);
    }
    if (item.maxTokens !== undefined) {
      if (typeof item.maxTokens !== "number" || !Number.isFinite(item.maxTokens) || item.maxTokens <= 0) {
        throw new HTTPException(400, { message: `模型 ${id} 的最大输出 token 必须为正数` });
      }
      entry.maxTokens = Math.round(item.maxTokens);
    }
    result.push(entry);
  }
  return result;
}

function mergeSecretMap(
  existing: Record<string, string> | undefined,
  incoming: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
  if (incoming === undefined) return existing;
  const next: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const key = rawKey.trim();
    if (!key || RESERVED_KEYS.has(key)) continue;
    if (rawVal === null) continue;
    if (typeof rawVal !== "string") {
      throw new HTTPException(400, { message: `请求头「${key}」的值必须是字符串` });
    }
    if (rawVal === "") {
      if (existing && Object.hasOwn(existing, key)) next[key] = existing[key];
    } else {
      next[key] = rawVal;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

async function readModelsFile(modelsPath: string): Promise<RawModelsFile> {
  try {
    const raw = await readJson<unknown>(modelsPath, {});
    if (!isObject(raw)) return {};
    return raw as RawModelsFile;
  } catch {
    return {};
  }
}

async function loadRuntimeAndSettings(agentDir: string, cwd: string) {
  const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const authPath = join(agentDir, "auth.json");
  const modelsPath = join(agentDir, "models.json");
  const runtime = await ModelRuntime.create({
    authPath,
    modelsPath,
    allowModelNetwork: false,
  });
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  return { runtime, settings, authPath, modelsPath };
}

async function builtinProviderCatalog(agentDir: string) {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const bare = await ModelRuntime.create({
    authPath: join(agentDir, ".__empty_auth__.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  return new Map(bare.getProviders().map((p) => [p.id, p]));
}

export async function getModelSettingsPayload(agentDir: string, cwd: string): Promise<ModelSettingsPayload> {
  const [{ runtime, settings, authPath, modelsPath }, builtins] = await Promise.all([
    loadRuntimeAndSettings(agentDir, cwd),
    builtinProviderCatalog(agentDir),
  ]);
  const [modelsFile, auth] = await Promise.all([
    readModelsFile(modelsPath),
    openAuthStorage(authPath),
  ]);
  const storedCreds = await auth.storage.list();
  const storedCredSet = new Set(storedCreds.map((c) => c.providerId));
  const rawProviders = isObject(modelsFile.providers) ? modelsFile.providers : {};

  const addedIds = new Set<string>([
    ...Object.keys(rawProviders).filter((id) => !RESERVED_KEYS.has(id)),
    ...storedCredSet,
  ]);

  const providers: AddedProviderSummary[] = [];
  for (const id of addedIds) {
    const rawCfg = Object.hasOwn(rawProviders, id) && isObject(rawProviders[id])
      ? (rawProviders[id] as RawProviderConfig)
      : undefined;
    const builtin = builtins.get(id);
    const runtimeProvider = runtime.getProvider(id);
    const rawCred = auth.readRaw(id);
    const runtimeModels = runtime.getModels(id);
    const builtinModels = builtin?.getModels() ?? [];
    const customModels: CustomModelEntry[] = Array.isArray(rawCfg?.models)
      ? rawCfg.models
          .filter((m): m is CustomModelEntry => isObject(m) && typeof m.id === "string" && m.id.length > 0)
          .map((m) => ({
            id: m.id,
            ...(m.name ? { name: m.name } : {}),
            ...(m.api ? { api: m.api } : {}),
            ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
            ...(Array.isArray(m.input) ? { input: m.input } : {}),
            ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
            ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
          }))
      : [];
    const rawKey = typeof rawCfg?.apiKey === "string" ? rawCfg.apiKey : rawCred?.key;
    const hasApiKey = Boolean(rawCred) || (typeof rawCfg?.apiKey === "string" && rawCfg.apiKey.length > 0 && rawCfg.apiKey !== NO_KEY_SENTINEL);
    const firstModel = runtimeModels[0] ?? builtinModels[0];

    providers.push({
      id,
      name: (typeof rawCfg?.name === "string" && rawCfg.name.trim()) || runtimeProvider?.name || builtin?.name || id,
      kind: builtin ? "preset" : "custom",
      api: (typeof rawCfg?.api === "string" && rawCfg.api) || firstModel?.api,
      baseUrl: (typeof rawCfg?.baseUrl === "string" && rawCfg.baseUrl) || builtin?.baseUrl || firstModel?.baseUrl,
      hasApiKey,
      apiKeyHint: rawCred && rawCred.type !== "api_key" ? rawCred.type : maskSecret(rawKey),
      authHeader: rawCfg?.authHeader,
      headerKeys: isObject(rawCfg?.headers) ? Object.keys(rawCfg.headers) : [],
      builtinModelCount: builtinModels.length,
      customModels,
      totalModelCount: runtimeModels.length,
    });
  }

  // Only return models belonging to added providers.
  const models: ModelListEntry[] = [];
  for (const id of addedIds) {
    for (const model of runtime.getModels(id)) {
      const m = model as typeof model & {
        thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
        input?: ("text" | "image")[];
      };
      models.push({
        provider: m.provider,
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        input: m.input,
        reasoning: m.reasoning,
        thinkingLevels: thinkingLevelsForModel(m),
      });
    }
  }

  const presetRank = new Map(FEATURED_PRESET_ORDER.map((id, idx) => [id, idx]));
  const presets: PresetProviderSummary[] = [...builtins.values()]
    .filter((p) => p.getModels().length > 0)
    .map((p) => {
      const first = p.getModels()[0];
      return {
        id: p.id,
        name: p.name || p.id,
        api: first?.api,
        baseUrl: p.baseUrl ?? first?.baseUrl,
        modelCount: p.getModels().length,
        added: addedIds.has(p.id),
      };
    })
    .sort((a, b) => {
      const ra = presetRank.get(a.id) ?? 999;
      const rb = presetRank.get(b.id) ?? 999;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

  const globalSettings = settings.getGlobalSettings();
  const provider = globalSettings.defaultProvider;
  const modelId = globalSettings.defaultModel;
  const validDefault =
    provider && modelId && addedIds.has(provider) && models.some((m) => m.provider === provider && m.id === modelId)
      ? { provider, modelId }
      : null;
  const defaultThinkingLevel = isThinkingLevel(globalSettings.defaultThinkingLevel)
    ? globalSettings.defaultThinkingLevel
    : "medium";

  return {
    models,
    providers,
    presets,
    defaultModel: validDefault,
    defaultThinkingLevel,
  };
}

export async function saveModelProvider(
  agentDir: string,
  cwd: string,
  mode: "create" | "update",
  providerIdInput: unknown,
  input: ProviderWriteInput,
): Promise<ModelSettingsPayload> {
  const id = validateProviderId(providerIdInput);
  const builtins = await builtinProviderCatalog(agentDir);
  const isBuiltin = builtins.has(id);
  const modelsPath = join(agentDir, "models.json");
  const authPath = join(agentDir, "auth.json");
  const [modelsFile, auth] = await Promise.all([
    readModelsFile(modelsPath),
    openAuthStorage(authPath),
  ]);
  const existingProviders = isObject(modelsFile.providers) ? modelsFile.providers : {};
  const existingCfg = Object.hasOwn(existingProviders, id) && isObject(existingProviders[id])
    ? (existingProviders[id] as RawProviderConfig)
    : undefined;
  const existingCred = auth.readRaw(id);
  const exists = Boolean(existingCfg) || Boolean(existingCred);

  if (mode === "create" && exists) {
    throw new HTTPException(409, { message: `模型提供商「${id}」已存在` });
  }
  if (mode === "update" && !exists) {
    throw new HTTPException(404, { message: `未找到模型提供商「${id}」` });
  }

  const trimmedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : undefined;
  const trimmedName = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  const parsedModels = input.models !== undefined ? normalizeCustomModels(input.models) : undefined;
  const mergedHeaders = mergeSecretMap(
    isObject(existingCfg?.headers) ? existingCfg.headers : undefined,
    input.headers,
  );

  if (isBuiltin) {
    // Preset provider: store API key in auth.json (when supplied) and optional overrides in models.json.
    if (!trimmedKey && mode === "create" && !existingCred && !existingCfg?.apiKey) {
      throw new HTTPException(400, { message: "添加预设模型提供商需要填写 API Key" });
    }

    const nextBaseUrl =
      input.baseUrl !== undefined
        ? input.baseUrl.trim()
          ? validateHttpUrl(input.baseUrl, "接口地址")
          : undefined
        : existingCfg?.baseUrl;
    const nextModels = parsedModels !== undefined ? parsedModels : existingCfg?.models;
    const nextName = input.name !== undefined ? trimmedName : existingCfg?.name;
    const nextApi =
      input.api !== undefined
        ? input.api.trim() || undefined
        : existingCfg?.api;

    if (nextApi && !(ALLOWED_PROVIDER_APIS as readonly string[]).includes(nextApi)) {
      throw new HTTPException(400, { message: `不支持的接口协议：${nextApi}` });
    }

    const nextOverlay: RawProviderConfig = {
      ...(existingCfg ?? {}),
    };
    if (nextName) nextOverlay.name = nextName;
    else delete nextOverlay.name;
    if (nextBaseUrl) nextOverlay.baseUrl = nextBaseUrl;
    else delete nextOverlay.baseUrl;
    if (nextApi) nextOverlay.api = nextApi;
    else delete nextOverlay.api;
    if (mergedHeaders) nextOverlay.headers = mergedHeaders;
    else delete nextOverlay.headers;
    if (nextModels && nextModels.length > 0) nextOverlay.models = nextModels;
    else delete nextOverlay.models;
    if (trimmedKey) delete nextOverlay.apiKey;

    const hasOverlayFields = Object.keys(nextOverlay).some(
      (k) => k !== "name" && nextOverlay[k] !== undefined,
    );
    const savedOverlay = hasOverlayFields ? nextOverlay : undefined;
    const shouldWriteOverlay = Boolean(savedOverlay || existingCfg);
    let previousOverlay: RawProviderConfig | undefined;

    if (shouldWriteOverlay) {
      await updateJson<RawModelsFile>(modelsPath, { providers: {} }, (current) => {
        const providers = isObject(current.providers) ? { ...current.providers } : {};
        previousOverlay = Object.hasOwn(providers, id) ? providers[id] : undefined;
        if (savedOverlay) providers[id] = savedOverlay;
        else delete providers[id];
        return { ...current, providers };
      });
    }
    if (trimmedKey) {
      try {
        await auth.storage.modify(id, async () => ({ type: "api_key", key: trimmedKey }));
      } catch (error) {
        if (shouldWriteOverlay) {
          await updateJson<RawModelsFile>(modelsPath, { providers: {} }, (current) => {
            const providers = isObject(current.providers) ? { ...current.providers } : {};
            // Restore only this provider's overlay if it still matches our write.
            if (!isDeepStrictEqual(providers[id], savedOverlay)) return current;
            if (previousOverlay !== undefined) providers[id] = previousOverlay;
            else delete providers[id];
            return { ...current, providers };
          });
        }
        throw error;
      }
    }
  } else {
    // Custom provider: persisted in models.json.
    const nextBaseUrl =
      input.baseUrl !== undefined
        ? validateHttpUrl(input.baseUrl, "接口地址")
        : existingCfg?.baseUrl
          ? validateHttpUrl(existingCfg.baseUrl, "接口地址")
          : validateHttpUrl(undefined, "接口地址");
    const nextApi =
      input.api !== undefined
        ? input.api.trim()
        : (typeof existingCfg?.api === "string" && existingCfg.api) || "openai-completions";
    if (!(ALLOWED_PROVIDER_APIS as readonly string[]).includes(nextApi)) {
      throw new HTTPException(400, { message: `不支持的接口协议：${nextApi}` });
    }
    const nextModels = parsedModels !== undefined ? parsedModels : (existingCfg?.models ?? []);
    if (nextModels.length === 0) {
      throw new HTTPException(400, { message: "自定义提供商至少需要添加一个模型" });
    }
    const nextApiKey =
      trimmedKey
        ? trimmedKey
        : typeof existingCfg?.apiKey === "string" && existingCfg.apiKey.length > 0
          ? existingCfg.apiKey
          : NO_KEY_SENTINEL;
    const nextName = input.name !== undefined ? trimmedName : existingCfg?.name;
    const nextAuthHeader =
      typeof input.authHeader === "boolean" ? input.authHeader : existingCfg?.authHeader;

    const nextConfig: RawProviderConfig = {
      ...(existingCfg ?? {}),
      ...(nextName ? { name: nextName } : {}),
      baseUrl: nextBaseUrl,
      api: nextApi,
      apiKey: nextApiKey,
      models: nextModels,
    };
    if (!nextName) delete nextConfig.name;
    if (mergedHeaders) nextConfig.headers = mergedHeaders;
    else delete nextConfig.headers;
    if (nextAuthHeader !== undefined) nextConfig.authHeader = nextAuthHeader;
    else delete nextConfig.authHeader;

    await updateJson<RawModelsFile>(modelsPath, { providers: {} }, (current) => {
      const providers = isObject(current.providers) ? { ...current.providers } : {};
      providers[id] = nextConfig;
      return { ...current, providers };
    });
  }

  return getModelSettingsPayload(agentDir, cwd);
}

export async function deleteModelProvider(
  agentDir: string,
  cwd: string,
  providerIdInput: unknown,
): Promise<ModelSettingsPayload> {
  const id = validateProviderId(providerIdInput);
  const modelsPath = join(agentDir, "models.json");
  const authPath = join(agentDir, "auth.json");
  const [modelsFile, auth] = await Promise.all([
    readModelsFile(modelsPath),
    openAuthStorage(authPath),
  ]);
  const existingProviders = isObject(modelsFile.providers) ? modelsFile.providers : {};
  const hasInModels = Object.hasOwn(existingProviders, id);
  const hasInAuth = Boolean(auth.readRaw(id));
  if (!hasInModels && !hasInAuth) {
    throw new HTTPException(404, { message: `未找到模型提供商「${id}」` });
  }

  if (hasInModels) {
    await updateJson<RawModelsFile>(modelsPath, { providers: {} }, (current) => {
      const providers = isObject(current.providers) ? { ...current.providers } : {};
      delete providers[id];
      return { ...current, providers };
    });
  }
  if (hasInAuth) {
    await auth.storage.delete(id);
  }

  // Reconcile default model if it belonged to the deleted provider.
  const settingsPath = join(agentDir, "settings.json");
  const currentSettings = await readJson<Record<string, unknown>>(settingsPath, {});
  if (isObject(currentSettings) && currentSettings.defaultProvider === id) {
    const updated = await getModelSettingsPayload(agentDir, cwd);
    const fallback = updated.models[0];
    await updateJson<Record<string, unknown>>(settingsPath, {}, (current) => {
      const next = isObject(current) ? { ...current } : {};
      if (fallback) {
        next.defaultProvider = fallback.provider;
        next.defaultModel = fallback.id;
      } else {
        delete next.defaultProvider;
        delete next.defaultModel;
      }
      return next;
    });
    return getModelSettingsPayload(agentDir, cwd);
  }

  return getModelSettingsPayload(agentDir, cwd);
}

function guessModelCapabilities(id: string): { reasoning: boolean; input: ("text" | "image")[] } {
  const lower = id.toLowerCase();
  const reasoning = /(?:^|[-_/])(r1|o1|o3|o4|thinking|reasoner|qwq|qwen3|claude-3-7|claude-4|claude-sonnet-4|claude-opus-4|gemini-2\.5|gemini-3)/.test(lower);
  const vision = /(?:vl|vision|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|claude-sonnet|claude-opus|gemini|pixtral|qvq|qwen2\.5-vl|qwen3-vl)/.test(lower);
  return { reasoning, input: vision ? ["text", "image"] : ["text"] };
}

export async function discoverRemoteModels(
  agentDir: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ models: CustomModelEntry[] }> {
  const baseUrl = validateHttpUrl(body.baseUrl, "接口地址");
  const api = typeof body.api === "string" && body.api.trim() ? body.api.trim() : "openai-completions";
  if (!(ALLOWED_PROVIDER_APIS as readonly string[]).includes(api)) {
    throw new HTTPException(400, { message: `不支持的接口协议：${api}` });
  }

  let apiKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : undefined;
  let storedHeaders: Record<string, string> | undefined;
  if (typeof body.providerId === "string" && body.providerId.trim()) {
    const pid = validateProviderId(body.providerId.trim());
    const modelsFile = await readModelsFile(join(agentDir, "models.json"));
    const existing = isObject(modelsFile.providers) && Object.hasOwn(modelsFile.providers, pid)
      ? modelsFile.providers[pid]
      : undefined;
    if (isObject(existing)) {
      if (!apiKey && typeof existing.apiKey === "string" && existing.apiKey !== NO_KEY_SENTINEL) {
        apiKey = existing.apiKey;
      }
      if (isObject(existing.headers)) storedHeaders = existing.headers as Record<string, string>;
    }
    if (!apiKey) {
      const auth = await openAuthStorage(join(agentDir, "auth.json"));
      const cred = await auth.storage.read(pid);
      if (cred?.key) apiKey = cred.key;
    }
  }

  // Resolve $ENV references if user entered one
  if (apiKey && /^\$[A-Z_][A-Z0-9_]*$/.test(apiKey)) {
    apiKey = process.env[apiKey.slice(1)];
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const extraHeaders = mergeSecretMap(
    storedHeaders,
    isObject(body.headers) ? (body.headers as Record<string, string | null>) : undefined,
  );
  if (extraHeaders) Object.assign(headers, extraHeaders);
  if (apiKey && apiKey !== NO_KEY_SENTINEL) {
    if (api === "anthropic-messages") {
      headers["x-api-key"] ??= apiKey;
      headers["anthropic-version"] ??= "2023-06-01";
    } else if (api !== "google-generative-ai") {
      headers.Authorization ??= `Bearer ${apiKey}`;
    }
  }

  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const endpoint =
    api === "google-generative-ai" && apiKey
      ? `${trimmedBase}/models?key=${encodeURIComponent(apiKey)}`
      : `${trimmedBase}/models`;

  const timeoutSignal = AbortSignal.timeout(10_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(endpoint, { method: "GET", headers, signal: combinedSignal });
  } catch (error) {
    throw new HTTPException(502, {
      message: error instanceof Error && error.name === "TimeoutError" ? "获取模型列表超时" : "无法连接到模型服务接口",
    });
  }

  if (!response.ok) {
    throw new HTTPException(502, { message: `模型服务返回异常状态 (${response.status})` });
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new HTTPException(502, { message: "模型列表响应不是有效的 JSON" });
  }

  const rawList: unknown[] =
    isObject(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : isObject(parsed) && Array.isArray(parsed.models)
        ? parsed.models
        : Array.isArray(parsed)
          ? parsed
          : [];

  const seen = new Set<string>();
  const models: CustomModelEntry[] = [];
  for (const item of rawList) {
    let id: string | undefined;
    let name: string | undefined;
    let contextWindow: number | undefined;
    if (typeof item === "string") {
      id = item.trim();
    } else if (isObject(item)) {
      const rawId = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined;
      id = rawId?.replace(/^models\//, "").trim();
      name = typeof item.display_name === "string"
        ? item.display_name.trim()
        : typeof item.displayName === "string"
          ? item.displayName.trim()
          : undefined;
      const rawCtx = typeof item.max_model_len === "number"
        ? item.max_model_len
        : typeof item.context_length === "number"
          ? item.context_length
          : typeof item.inputTokenLimit === "number"
            ? item.inputTokenLimit
            : undefined;
      if (rawCtx && Number.isFinite(rawCtx) && rawCtx > 0) contextWindow = Math.round(rawCtx);
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const caps = guessModelCapabilities(id);
    models.push({
      id,
      ...(name && name !== id ? { name } : {}),
      reasoning: caps.reasoning,
      input: caps.input,
      ...(contextWindow ? { contextWindow } : {}),
    });
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return { models };
}

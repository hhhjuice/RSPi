import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ThinkingLevel } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { isObject, mergeSecretMap, readJson, RESERVED_KEYS, stampPaths, updateJson, validateSafeId, withFileLock } from "./json-store.js";
import { openAuthStorage } from "./pi-mcp.js";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const ALLOWED_PROVIDER_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export const NO_KEY_SENTINEL = "not-needed";
const FEATURED_RANK = new Map(["openai", "anthropic", "google", "deepseek", "openrouter", "qwen-token-plan-cn", "qwen-token-plan", "moonshotai-cn", "moonshotai", "minimax-cn", "minimax", "xai", "groq", "mistral", "nvidia", "together", "fireworks", "huggingface"].map((id, i) => [id, i]));

export interface CustomModelEntry { id: string; name?: string; api?: string; reasoning?: boolean; input?: ("text" | "image")[]; contextWindow?: number; maxTokens?: number }
type RawProviderConfig = Record<string, unknown> & { name?: string; baseUrl?: string; apiKey?: string; api?: string; authHeader?: boolean; headers?: Record<string, string>; models?: CustomModelEntry[] };
type RawModelsFile = Record<string, unknown> & { providers?: Record<string, RawProviderConfig> };
export interface ModelListEntry { provider: string; id: string; name: string; contextWindow?: number; maxTokens?: number; input?: ("text" | "image")[]; reasoning?: boolean; thinkingLevels: ThinkingLevel[] }
export interface AddedProviderSummary { id: string; name: string; kind: "preset" | "custom"; api?: string; baseUrl?: string; hasApiKey: boolean; apiKeyHint?: string; authHeader?: boolean; headerKeys: string[]; builtinModelCount: number; customModels: CustomModelEntry[]; totalModelCount: number }
export interface PresetProviderSummary { id: string; name: string; api?: string; baseUrl?: string; modelCount: number; added: boolean }
export interface ModelSettingsPayload { models: ModelListEntry[]; providers: AddedProviderSummary[]; presets: PresetProviderSummary[]; defaultModel: { provider: string; modelId: string } | null; defaultThinkingLevel: ThinkingLevel }
export interface ProviderWriteInput { id?: string; kind?: "preset" | "custom"; name?: string; api?: string; baseUrl?: string; apiKey?: string; authHeader?: boolean; headers?: Record<string, string | null>; models?: CustomModelEntry[] }

export { isObject, mergeSecretMap };
export const isThinkingLevel = (v: unknown): v is ThinkingLevel => typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
export const validateProviderId = (id: unknown) => validateSafeId(id, "提供商标识无效，仅支持字母、数字及 . _ -");
export function validateHttpUrl(value: unknown, field = "接口地址"): string {
  if (typeof value !== "string" || !value.trim()) throw new HTTPException(400, { message: `请提供有效的${field}` });
  let u: URL; try { u = new URL(value.trim()); } catch { throw new HTTPException(400, { message: `${field}格式无效` }); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HTTPException(400, { message: `${field}仅支持 http 或 https` });
  return value.trim();
}

const maskSecret = (raw?: string) => !raw || raw === NO_KEY_SENTINEL ? undefined : /^\$[A-Z_][A-Z0-9_]*$/.test(raw) ? raw : raw.length >= 12 ? `${raw.slice(0, 3)}••••${raw.slice(-3)}` : "••••••";
const thinkingLevelsFor = (m: { reasoning?: boolean; thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>> }): ThinkingLevel[] => {
  if (!m.reasoning) return ["off"];
  const mapped = m.thinkingLevelMap && THINKING_LEVELS.filter((l) => l === "off" || (m.thinkingLevelMap![l] !== undefined && m.thinkingLevelMap![l] !== null));
  return mapped && mapped.length > 1 ? mapped : ["off", "minimal", "low", "medium", "high", "xhigh"];
};
const setOrDel = (o: Record<string, unknown>, k: string, v: unknown) => { if (v !== undefined && (!Array.isArray(v) || v.length)) o[k] = v; else delete o[k]; };
const checkApi = (api: string) => { if (!(ALLOWED_PROVIDER_APIS as readonly string[]).includes(api)) throw new HTTPException(400, { message: `不支持的接口协议：${api}` }); };
const pickModel = (m: CustomModelEntry): CustomModelEntry => ({
  id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.api ? { api: m.api } : {}), ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
  ...(Array.isArray(m.input) ? { input: m.input } : {}), ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}), ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
});
const patchProvider = (modelsPath: string, id: string, value: RawProviderConfig | undefined, onPrev?: (p: RawProviderConfig | undefined) => void) =>
  updateJson<RawModelsFile>(modelsPath, { providers: {} }, (cur) => {
    const providers = isObject(cur.providers) ? { ...cur.providers } : {};
    onPrev?.(Object.hasOwn(providers, id) ? providers[id] : undefined);
    if (value) providers[id] = value; else delete providers[id];
    return { ...cur, providers };
  });

function normalizeCustomModels(raw: unknown): CustomModelEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HTTPException(400, { message: "模型列表格式无效" });
  const seen = new Set<string>(), out: CustomModelEntry[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== "string" || !item.id.trim()) throw new HTTPException(400, { message: "每个模型都必须提供有效的模型 ID" });
    const id = item.id.trim(); if (seen.has(id)) throw new HTTPException(400, { message: `模型 ID 重复：${id}` }); seen.add(id);
    const e: CustomModelEntry = { id };
    if (typeof item.name === "string" && item.name.trim()) e.name = item.name.trim();
    if (typeof item.api === "string" && item.api.trim()) { checkApi(item.api.trim()); e.api = item.api.trim(); }
    if (typeof item.reasoning === "boolean") e.reasoning = item.reasoning;
    if (Array.isArray(item.input)) { const mods = [...new Set(item.input.filter((m): m is "text" | "image" => m === "text" || m === "image"))]; if (mods.length) e.input = mods; }
    for (const [k, label] of [["contextWindow", "上下文窗口"], ["maxTokens", "最大输出 token"]] as const) {
      if (item[k] !== undefined) {
        if (typeof item[k] !== "number" || !Number.isFinite(item[k]) || item[k] <= 0) throw new HTTPException(400, { message: `模型 ${id} 的${label}必须为正数` });
        e[k] = Math.round(item[k]);
      }
    }
    out.push(e);
  }
  return out;
}

export const readModelsFile = (p: string): Promise<RawModelsFile> => readJson<unknown>(p, {}).then((r) => (isObject(r) ? (r as RawModelsFile) : {})).catch(() => ({}));
let cachedBuiltins: Promise<Map<string, ReturnType<Awaited<ReturnType<typeof import("@earendil-works/pi-coding-agent")["ModelRuntime"]["create"]>>["getProviders"]>[number]>> | undefined;
export const builtinProviderCatalog = (agentDir: string) => {
  if (!cachedBuiltins) {
    const pending = (async () => {
      const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
      return new Map((await ModelRuntime.create({ authPath: join(agentDir, ".__empty_auth__.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false })).getProviders().map((p) => [p.id, p]));
    })().catch((err) => {
      if (cachedBuiltins === pending) cachedBuiltins = undefined;
      throw err;
    });
    cachedBuiltins = pending;
  }
  return cachedBuiltins;
};

const payloadCache = new Map<string, { stamp: string; payload: ModelSettingsPayload }>();
export const invalidateModelCache = (agentDir: string) => { payloadCache.delete(agentDir); };

export async function getModelSettingsPayload(agentDir: string, cwd: string): Promise<ModelSettingsPayload> {
  const authPath = join(agentDir, "auth.json"), modelsPath = join(agentDir, "models.json"), settingsPath = join(agentDir, "settings.json");
  const stamp = await stampPaths([modelsPath, authPath, settingsPath]), cached = payloadCache.get(agentDir);
  if (cached?.stamp === stamp) return cached.payload;
  const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const [runtime, builtins, modelsFile, auth] = await Promise.all([ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false }), builtinProviderCatalog(agentDir), readModelsFile(modelsPath), openAuthStorage(authPath)]);
  const gs = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings(), rawProviders = isObject(modelsFile.providers) ? modelsFile.providers : {};
  const addedIds = new Set([...Object.keys(rawProviders).filter((id) => !RESERVED_KEYS.has(id)), ...(await auth.storage.list()).map((c) => c.providerId)]);
  const providers: AddedProviderSummary[] = [], models: ModelListEntry[] = [];
  for (const id of addedIds) {
    const cfg = Object.hasOwn(rawProviders, id) && isObject(rawProviders[id]) ? (rawProviders[id] as RawProviderConfig) : undefined;
    const builtin = builtins.get(id), rp = runtime.getProvider(id), cred = auth.readRaw(id);
    const rModels = runtime.getModels(id), bModels = builtin?.getModels() ?? [], bIds = new Set(bModels.map((m) => m.id));
    const customModels = Array.isArray(cfg?.models) ? cfg.models.filter((m): m is CustomModelEntry => isObject(m) && typeof m.id === "string" && !!m.id && !bIds.has(m.id)).map(pickModel) : [];
    const first = rModels[0] ?? bModels[0], rawKey = typeof cfg?.apiKey === "string" ? cfg.apiKey : cred?.key;
    providers.push({
      id, name: (typeof cfg?.name === "string" && cfg.name.trim()) || rp?.name || builtin?.name || id, kind: builtin ? "preset" : "custom",
      api: (typeof cfg?.api === "string" && cfg.api) || first?.api, baseUrl: (typeof cfg?.baseUrl === "string" && cfg.baseUrl) || builtin?.baseUrl || first?.baseUrl,
      hasApiKey: Boolean(cred) || (typeof cfg?.apiKey === "string" && !!cfg.apiKey && cfg.apiKey !== NO_KEY_SENTINEL),
      apiKeyHint: cred && cred.type !== "api_key" ? cred.type : maskSecret(rawKey), authHeader: cfg?.authHeader,
      headerKeys: isObject(cfg?.headers) ? Object.keys(cfg.headers) : [], builtinModelCount: bModels.length, customModels, totalModelCount: rModels.length,
    });
    for (const model of rModels) {
      const m = model as typeof model & { thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>; input?: ("text" | "image")[] };
      models.push({ provider: m.provider, id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, input: m.input, reasoning: m.reasoning, thinkingLevels: thinkingLevelsFor(m) });
    }
  }
  const presets: PresetProviderSummary[] = [...builtins.values()].filter((p) => p.getModels().length > 0)
    .map((p) => ({ id: p.id, name: p.name || p.id, api: p.getModels()[0]?.api, baseUrl: p.baseUrl ?? p.getModels()[0]?.baseUrl, modelCount: p.getModels().length, added: addedIds.has(p.id) }))
    .sort((a, b) => ((FEATURED_RANK.get(a.id) ?? 999) - (FEATURED_RANK.get(b.id) ?? 999)) || a.name.localeCompare(b.name));
  const defaultModel = gs.defaultProvider && gs.defaultModel && addedIds.has(gs.defaultProvider) && models.some((m) => m.provider === gs.defaultProvider && m.id === gs.defaultModel) ? { provider: gs.defaultProvider, modelId: gs.defaultModel } : null;
  const payload: ModelSettingsPayload = { models, providers, presets, defaultModel, defaultThinkingLevel: isThinkingLevel(gs.defaultThinkingLevel) ? gs.defaultThinkingLevel : "medium" };
  payloadCache.set(agentDir, { stamp, payload }); return payload;
}

const hasPresetOverlay = (c: RawProviderConfig) => Boolean((Array.isArray(c.models) && c.models.length) || c.baseUrl || c.headers || c.compat || (isObject(c.modelOverrides) && Object.keys(c.modelOverrides).length) || c.apiKey || c.oauth || c.authHeader !== undefined);

export async function saveModelProvider(agentDir: string, cwd: string, mode: "create" | "update", idIn: unknown, input: ProviderWriteInput): Promise<ModelSettingsPayload> {
  const id = validateProviderId(idIn), builtins = await builtinProviderCatalog(agentDir), isBuiltin = builtins.has(id);
  const modelsPath = join(agentDir, "models.json"), authPath = join(agentDir, "auth.json");
  const trimmedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : undefined, trimmedName = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  const parsedModels = input.models !== undefined ? normalizeCustomModels(input.models) : undefined;
  await withFileLock(`${modelsPath}:provider`, async () => {
    const [mf, auth] = await Promise.all([readModelsFile(modelsPath), openAuthStorage(authPath)]);
    const exCfg = isObject(mf.providers) && Object.hasOwn(mf.providers, id) && isObject(mf.providers[id]) ? (mf.providers[id] as RawProviderConfig) : undefined;
    const exists = Boolean(exCfg) || Boolean(auth.readRaw(id));
    if (mode === "create" && exists) throw new HTTPException(409, { message: `模型提供商「${id}」已存在` });
    if (mode === "update" && !exists) throw new HTTPException(404, { message: `未找到模型提供商「${id}」` });
    const mergedHeaders = mergeSecretMap(isObject(exCfg?.headers) ? exCfg.headers : undefined, input.headers);
    if (isBuiltin) {
      if (!trimmedKey && mode === "create" && !auth.readRaw(id) && !exCfg?.apiKey) throw new HTTPException(400, { message: "添加预设模型提供商需要填写 API Key" });
      const catalogIds = new Set(builtins.get(id)!.getModels().map((m) => m.id));
      if (parsedModels?.some((m) => catalogIds.has(m.id))) throw new HTTPException(400, { message: "该模型的能力由提供商自动提供，无需手动配置" });
      const nextApi = input.api !== undefined ? input.api.trim() || undefined : exCfg?.api; if (nextApi) checkApi(nextApi);
      const next: RawProviderConfig = { ...(exCfg ?? {}) };
      setOrDel(next, "name", input.name !== undefined ? trimmedName : exCfg?.name);
      setOrDel(next, "baseUrl", input.baseUrl !== undefined ? (input.baseUrl.trim() ? validateHttpUrl(input.baseUrl) : undefined) : exCfg?.baseUrl);
      setOrDel(next, "api", nextApi); setOrDel(next, "headers", mergedHeaders);
      const rawM = parsedModels ?? (Array.isArray(exCfg?.models) ? exCfg.models.filter((m): m is CustomModelEntry => isObject(m) && typeof m.id === "string" && !!m.id) : undefined);
      setOrDel(next, "models", rawM?.filter((m) => !catalogIds.has(m.id)));
      if (trimmedKey) delete next.apiKey;
      const saved = hasPresetOverlay(next) ? next : undefined, shouldWrite = Boolean(saved || exCfg);
      let prev: RawProviderConfig | undefined;
      if (shouldWrite) await patchProvider(modelsPath, id, saved, (p) => { prev = p; });
      if (trimmedKey) {
        try { await auth.storage.modify(id, async () => ({ type: "api_key", key: trimmedKey })); }
        catch (err) {
          if (shouldWrite) await updateJson<RawModelsFile>(modelsPath, { providers: {} }, (cur) => {
            const providers = isObject(cur.providers) ? { ...cur.providers } : {};
            if (!isDeepStrictEqual(providers[id], saved)) return cur;
            if (prev !== undefined) providers[id] = prev; else delete providers[id];
            return { ...cur, providers };
          });
          throw err;
        }
      }
    } else {
      const nextApi = input.api !== undefined ? input.api.trim() : (typeof exCfg?.api === "string" && exCfg.api) || "openai-completions";
      checkApi(nextApi);
      const nextModels = parsedModels ?? (exCfg?.models ?? []);
      if (!nextModels.length) throw new HTTPException(400, { message: "自定义提供商至少需要添加一个模型" });
      const next: RawProviderConfig = { ...(exCfg ?? {}), baseUrl: validateHttpUrl(input.baseUrl !== undefined ? input.baseUrl : exCfg?.baseUrl), api: nextApi, models: nextModels, apiKey: trimmedKey || (typeof exCfg?.apiKey === "string" && exCfg.apiKey) || NO_KEY_SENTINEL };
      setOrDel(next, "name", input.name !== undefined ? trimmedName : exCfg?.name); setOrDel(next, "headers", mergedHeaders);
      setOrDel(next, "authHeader", typeof input.authHeader === "boolean" ? input.authHeader : exCfg?.authHeader);
      await patchProvider(modelsPath, id, next);
    }
  });
  invalidateModelCache(agentDir); return getModelSettingsPayload(agentDir, cwd);
}

export async function deleteModelProvider(agentDir: string, cwd: string, idIn: unknown): Promise<ModelSettingsPayload> {
  const id = validateProviderId(idIn), modelsPath = join(agentDir, "models.json"), authPath = join(agentDir, "auth.json"), settingsPath = join(agentDir, "settings.json");
  await withFileLock(`${modelsPath}:provider`, async () => {
    const [mf, auth] = await Promise.all([readModelsFile(modelsPath), openAuthStorage(authPath)]);
    const inModels = isObject(mf.providers) && Object.hasOwn(mf.providers, id), inAuth = Boolean(auth.readRaw(id));
    if (!inModels && !inAuth) throw new HTTPException(404, { message: `未找到模型提供商「${id}」` });
    if (inModels) await patchProvider(modelsPath, id, undefined);
    if (inAuth) await auth.storage.delete(id);
  });
  invalidateModelCache(agentDir);
  const currentSettings = await readJson<unknown>(settingsPath, {});
  if (isObject(currentSettings) && currentSettings.defaultProvider === id) {
    const fallback = (await getModelSettingsPayload(agentDir, cwd)).models[0];
    await updateJson<Record<string, unknown>>(settingsPath, {}, (cur) => {
      const next = isObject(cur) ? { ...cur } : {};
      if (fallback) { next.defaultProvider = fallback.provider; next.defaultModel = fallback.id; } else { delete next.defaultProvider; delete next.defaultModel; }
      return next;
    });
    invalidateModelCache(agentDir);
  }
  return getModelSettingsPayload(agentDir, cwd);
}

export { discoverRemoteModels, resolveDiscoveredCapabilities, type CatalogCapabilities, type ModelCapabilityCatalog } from "./model-discovery.js";

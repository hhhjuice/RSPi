import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { readJson } from "./json-store.js";
import { ALLOWED_PROVIDER_APIS, NO_KEY_SENTINEL, builtinProviderCatalog, isObject, mergeSecretMap, readModelsFile, validateHttpUrl, validateProviderId, type CustomModelEntry } from "./model-providers.js";
import { openAuthStorage } from "./pi-mcp.js";

export interface CatalogCapabilities { reasoning?: boolean; input?: ("text" | "image")[] }
export interface ModelCapabilityCatalog { exact: Map<string, CatalogCapabilities>; bare: Map<string, CatalogCapabilities> }

const stripVendor = (id: string) => id.slice(id.lastIndexOf("/") + 1);
const nonEmpty = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const normMods = (raw: unknown): ("text" | "image")[] | undefined => { const m = Array.isArray(raw) ? [...new Set(raw.filter((x): x is "text" | "image" => x === "text" || x === "image"))] : []; return m.length ? m : undefined; };
const mergeCaps = (prev: CatalogCapabilities | undefined, next: CatalogCapabilities, overwrite: boolean): CatalogCapabilities => {
  const reasoning = overwrite ? (next.reasoning ?? prev?.reasoning) : (prev?.reasoning ?? next.reasoning), input = overwrite ? (next.input ?? prev?.input) : (prev?.input ?? next.input);
  return { ...(reasoning !== undefined ? { reasoning } : {}), ...(input ? { input: [...input] } : {}) };
};

function indexModel(cat: ModelCapabilityCatalog, directBare: Set<string>, m: { id: string; reasoning?: boolean; input?: ("text" | "image")[] }) {
  const key = m.id.trim().toLowerCase(), caps: CatalogCapabilities = { ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}), ...(m.input?.length ? { input: [...m.input] } : {}) };
  if (!key || (caps.reasoning === undefined && caps.input === undefined)) return;
  cat.exact.set(key, mergeCaps(cat.exact.get(key), caps, false));
  const bare = stripVendor(key); if (!bare) return;
  if (bare === key) { cat.bare.set(bare, mergeCaps(cat.bare.get(bare), caps, !directBare.has(bare))); directBare.add(bare); }
  else if (!directBare.has(bare)) cat.bare.set(bare, mergeCaps(cat.bare.get(bare), caps, false));
}

async function buildCatalog(agentDir: string, builtins: Awaited<ReturnType<typeof builtinProviderCatalog>>) {
  const cat: ModelCapabilityCatalog = { exact: new Map(), bare: new Map() }, directBare = new Set<string>();
  for (const p of builtins.values()) for (const m of p.getModels()) { const mm = m as typeof m & { input?: unknown }; indexModel(cat, directBare, { id: mm.id, ...(typeof mm.reasoning === "boolean" ? { reasoning: mm.reasoning } : {}), input: normMods(mm.input) }); }
  const raw = await readJson<unknown>(join(agentDir, "models-store.json"), {}).catch(() => ({}));
  if (isObject(raw)) for (const pe of Object.values(raw)) if (isObject(pe) && Array.isArray(pe.models)) {
    for (const m of pe.models) if (isObject(m) && typeof m.id === "string" && m.id.trim() && (m.type === undefined || m.type === "chat")) indexModel(cat, directBare, { id: m.id.trim(), ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}), input: normMods(m.input) });
  }
  return cat;
}

export function resolveDiscoveredCapabilities(item: unknown, id: string, catalog: ModelCapabilityCatalog): { reasoning: boolean; input: ("text" | "image")[] } {
  let reasoning: boolean | undefined, input: ("text" | "image")[] | undefined;
  if (isObject(item)) {
    const mods = isObject(item.architecture) && Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities.filter((m): m is string => typeof m === "string").map((m) => m.trim().toLowerCase()).filter(Boolean) : [];
    if (mods.length) input = mods.includes("image") ? ["text", "image"] : ["text"];
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters.filter((p): p is string => typeof p === "string").map((p) => p.trim().toLowerCase()).filter(Boolean) : [];
    if (params.length) reasoning = params.includes("reasoning");
  }
  if (reasoning === undefined || input === undefined) {
    const lower = id.trim().toLowerCase(), stripped = stripVendor(lower);
    for (const m of [catalog.exact.get(lower), ...(stripped !== lower ? [catalog.exact.get(stripped)] : []), catalog.bare.get(stripped)]) {
      if (!m) continue;
      reasoning ??= m.reasoning; if (input === undefined && m.input !== undefined) input = [...m.input];
      if (reasoning !== undefined && input !== undefined) break;
    }
  }
  if (reasoning === undefined || input === undefined) {
    const l = id.toLowerCase();
    reasoning ??= /(?:^|[-_/])(r1|o1|o3|o4|thinking|reasoner|qwq|qwen3|claude-3-7|claude-4|claude-sonnet-4|claude-opus-4|gemini-2\.5|gemini-3)/.test(l);
    input ??= /(?:vl|vision|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|claude-sonnet|claude-opus|gemini|pixtral|qvq|qwen2\.5-vl|qwen3-vl)/.test(l) ? ["text", "image"] : ["text"];
  }
  return { reasoning, input };
}

export async function discoverRemoteModels(agentDir: string, body: Record<string, unknown>, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<{ models: CustomModelEntry[] }> {
  const baseUrl = validateHttpUrl(body.baseUrl, "接口地址"), api = nonEmpty(body.api) ?? "openai-completions";
  if (!(ALLOWED_PROVIDER_APIS as readonly string[]).includes(api)) throw new HTTPException(400, { message: `不支持的接口协议：${api}` });
  let providerId: string | undefined, apiKey = nonEmpty(body.apiKey), storedHeaders: Record<string, string> | undefined;
  const rawPid = nonEmpty(body.providerId);
  if (rawPid) {
    providerId = validateProviderId(rawPid);
    const mf = await readModelsFile(join(agentDir, "models.json")), ex = isObject(mf.providers) && Object.hasOwn(mf.providers, providerId) ? mf.providers[providerId] : undefined;
    if (isObject(ex)) {
      if (!apiKey && typeof ex.apiKey === "string" && ex.apiKey !== NO_KEY_SENTINEL) apiKey = ex.apiKey;
      if (isObject(ex.headers)) storedHeaders = ex.headers as Record<string, string>;
    }
    if (!apiKey) apiKey = (await (await openAuthStorage(join(agentDir, "auth.json"))).storage.read(providerId))?.key;
  }
  if (apiKey && /^\$[A-Z_][A-Z0-9_]*$/.test(apiKey)) apiKey = process.env[apiKey.slice(1)];
  const headers: Record<string, string> = { Accept: "application/json", ...(mergeSecretMap(storedHeaders, isObject(body.headers) ? body.headers : undefined) ?? {}) };
  if (apiKey && apiKey !== NO_KEY_SENTINEL) {
    if (api === "anthropic-messages") { headers["x-api-key"] ??= apiKey; headers["anthropic-version"] ??= "2023-06-01"; }
    else if (api !== "google-generative-ai") headers.Authorization ??= `Bearer ${apiKey}`;
  }
  const base = baseUrl.replace(/\/+$/, ""), endpoint = api === "google-generative-ai" && apiKey ? `${base}/models?key=${encodeURIComponent(apiKey)}` : `${base}/models`, timeout = AbortSignal.timeout(10_000);
  let res: Response, parsed: unknown;
  try { res = await fetchImpl(endpoint, { method: "GET", headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
  catch (e) { throw new HTTPException(502, { message: e instanceof Error && e.name === "TimeoutError" ? "获取模型列表超时" : "无法连接到模型服务接口" }); }
  if (!res.ok) throw new HTTPException(502, { message: `模型服务返回异常状态 (${res.status})` });
  try { parsed = await res.json(); } catch { throw new HTTPException(502, { message: "模型列表响应不是有效的 JSON" }); }
  const rawList: unknown[] = isObject(parsed) && Array.isArray(parsed.data) ? parsed.data : isObject(parsed) && Array.isArray(parsed.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
  const builtins = await builtinProviderCatalog(agentDir), excluded = providerId && builtins.has(providerId) ? new Set(builtins.get(providerId)!.getModels().map((m) => m.id)) : undefined;
  const catalog = await buildCatalog(agentDir, builtins), seen = new Set<string>(), models: CustomModelEntry[] = [];
  for (const item of rawList) {
    const id = (typeof item === "string" ? nonEmpty(item) : isObject(item) ? nonEmpty(item.id) ?? nonEmpty(item.name) : undefined)?.replace(/^models\//, "").trim();
    if (!id || seen.has(id) || excluded?.has(id)) continue;
    seen.add(id);
    const name = isObject(item) ? nonEmpty(item.display_name) ?? nonEmpty(item.displayName) : undefined;
    const rawCtx = isObject(item) ? [item.max_model_len, item.context_length, item.inputTokenLimit].find((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0) : undefined;
    const caps = resolveDiscoveredCapabilities(item, id, catalog);
    models.push({ id, ...(name && name !== id ? { name } : {}), reasoning: caps.reasoning, input: caps.input, ...(rawCtx ? { contextWindow: Math.round(rawCtx) } : {}) });
  }
  return { models: models.sort((a, b) => a.id.localeCompare(b.id)) };
}

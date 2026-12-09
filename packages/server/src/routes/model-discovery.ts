import { join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { readJson } from "./json-store.js";
import {
  ALLOWED_PROVIDER_APIS,
  NO_KEY_SENTINEL,
  builtinProviderCatalog,
  isObject,
  mergeSecretMap,
  readModelsFile,
  validateHttpUrl,
  validateProviderId,
  type CustomModelEntry,
} from "./model-providers.js";
import { openAuthStorage } from "./pi-mcp.js";

export interface CatalogCapabilities {
  reasoning?: boolean;
  input?: ("text" | "image")[];
}

export interface ModelCapabilityCatalog {
  exact: Map<string, CatalogCapabilities>;
  bare: Map<string, CatalogCapabilities>;
}

function stripVendorPrefix(id: string): string {
  const idx = id.lastIndexOf("/");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

function normalizeModalities(raw: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const modalities = [...new Set(raw.filter((m): m is "text" | "image" => m === "text" || m === "image"))];
  return modalities.length > 0 ? modalities : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeRemoteModelId(raw: unknown): string | undefined {
  const trimmed = nonEmptyString(raw);
  if (!trimmed) return undefined;
  return trimmed.replace(/^models\//, "").trim() || undefined;
}

function mergeCapabilities(
  prev: CatalogCapabilities | undefined,
  next: CatalogCapabilities,
  overwrite: boolean,
): CatalogCapabilities {
  if (!prev) {
    return {
      ...(next.reasoning !== undefined ? { reasoning: next.reasoning } : {}),
      ...(next.input !== undefined ? { input: [...next.input] } : {}),
    };
  }
  const reasoning = overwrite ? (next.reasoning ?? prev.reasoning) : (prev.reasoning ?? next.reasoning);
  const input = overwrite ? (next.input ?? prev.input) : (prev.input ?? next.input);
  return {
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(input !== undefined ? { input: [...input] } : {}),
  };
}

function indexCatalogModel(
  catalog: ModelCapabilityCatalog,
  directBareKeys: Set<string>,
  model: { id: string; reasoning?: boolean; input?: ("text" | "image")[] },
  overwrite: boolean,
) {
  const key = model.id.trim().toLowerCase();
  if (!key) return;
  const caps: CatalogCapabilities = {
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
    ...(model.input && model.input.length > 0 ? { input: [...model.input] } : {}),
  };
  if (caps.reasoning === undefined && caps.input === undefined) return;
  catalog.exact.set(key, mergeCapabilities(catalog.exact.get(key), caps, overwrite));
  const bare = stripVendorPrefix(key);
  if (!bare) return;
  const isDirect = bare === key;
  if (isDirect) {
    catalog.bare.set(bare, mergeCapabilities(catalog.bare.get(bare), caps, overwrite || !directBareKeys.has(bare)));
    directBareKeys.add(bare);
  } else if (!directBareKeys.has(bare)) {
    catalog.bare.set(bare, mergeCapabilities(catalog.bare.get(bare), caps, overwrite));
  }
}

async function readCachedModelsStore(
  agentDir: string,
): Promise<Array<{ id: string; reasoning?: boolean; input?: ("text" | "image")[] }>> {
  try {
    const raw = await readJson<unknown>(join(agentDir, "models-store.json"), {});
    if (!isObject(raw)) return [];
    const entries: Array<{ id: string; reasoning?: boolean; input?: ("text" | "image")[] }> = [];
    for (const providerEntry of Object.values(raw)) {
      if (!isObject(providerEntry) || !Array.isArray(providerEntry.models)) continue;
      for (const model of providerEntry.models) {
        if (!isObject(model) || typeof model.id !== "string" || !model.id.trim()) continue;
        if (model.type !== undefined && model.type !== "chat") continue;
        const input = normalizeModalities(model.input);
        entries.push({
          id: model.id.trim(),
          ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
          ...(input ? { input } : {}),
        });
      }
    }
    return entries;
  } catch {
    return [];
  }
}

async function buildCapabilityCatalog(
  agentDir: string,
  builtins: Awaited<ReturnType<typeof builtinProviderCatalog>>,
): Promise<ModelCapabilityCatalog> {
  const catalog: ModelCapabilityCatalog = { exact: new Map(), bare: new Map() };
  const directBareKeys = new Set<string>();
  for (const provider of builtins.values()) {
    for (const model of provider.getModels()) {
      const m = model as typeof model & { input?: unknown };
      indexCatalogModel(
        catalog,
        directBareKeys,
        {
          id: m.id,
          ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          input: normalizeModalities(m.input),
        },
        false,
      );
    }
  }
  const cachedModels = await readCachedModelsStore(agentDir);
  for (const model of cachedModels) {
    indexCatalogModel(catalog, directBareKeys, model, false);
  }
  return catalog;
}

function guessModelCapabilities(id: string): { reasoning: boolean; input: ("text" | "image")[] } {
  const lower = id.toLowerCase();
  const reasoning = /(?:^|[-_/])(r1|o1|o3|o4|thinking|reasoner|qwq|qwen3|claude-3-7|claude-4|claude-sonnet-4|claude-opus-4|gemini-2\.5|gemini-3)/.test(lower);
  const vision = /(?:vl|vision|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|claude-sonnet|claude-opus|gemini|pixtral|qvq|qwen2\.5-vl|qwen3-vl)/.test(lower);
  return { reasoning, input: vision ? ["text", "image"] : ["text"] };
}

export function resolveDiscoveredCapabilities(
  item: unknown,
  id: string,
  catalog: ModelCapabilityCatalog,
): { reasoning: boolean; input: ("text" | "image")[] } {
  let reasoning: boolean | undefined;
  let input: ("text" | "image")[] | undefined;

  // 1. Verified provider native capability fields (OpenRouter only).
  if (isObject(item)) {
    if (isObject(item.architecture) && Array.isArray(item.architecture.input_modalities)) {
      const modalities = item.architecture.input_modalities
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.trim().toLowerCase())
        .filter(Boolean);
      if (modalities.length > 0) {
        input = modalities.includes("image") ? ["text", "image"] : ["text"];
      }
    }
    if (Array.isArray(item.supported_parameters)) {
      const params = item.supported_parameters
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean);
      if (params.length > 0) {
        reasoning = params.includes("reasoning");
      }
    }
  }

  // 2. Match Pi model catalog (exact ID, then stripped vendor/ prefix) for undetermined dimensions.
  if (reasoning === undefined || input === undefined) {
    const lower = id.trim().toLowerCase();
    const stripped = stripVendorPrefix(lower);
    const candidates = [
      catalog.exact.get(lower),
      ...(stripped !== lower ? [catalog.exact.get(stripped)] : []),
      catalog.bare.get(stripped),
    ];
    for (const matched of candidates) {
      if (!matched) continue;
      if (reasoning === undefined && matched.reasoning !== undefined) reasoning = matched.reasoning;
      if (input === undefined && matched.input !== undefined) input = [...matched.input];
      if (reasoning !== undefined && input !== undefined) break;
    }
  }

  // 3. Fallback to heuristic guesses for any remaining undetermined dimensions.
  if (reasoning === undefined || input === undefined) {
    const guessed = guessModelCapabilities(id);
    if (reasoning === undefined) reasoning = guessed.reasoning;
    if (input === undefined) input = guessed.input;
  }

  return { reasoning, input };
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

  let providerId: string | undefined;
  let apiKey = typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : undefined;
  let storedHeaders: Record<string, string> | undefined;
  if (typeof body.providerId === "string" && body.providerId.trim()) {
    const pid = validateProviderId(body.providerId.trim());
    providerId = pid;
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

  const builtins = await builtinProviderCatalog(agentDir);
  const excludedCatalogIds =
    providerId && builtins.has(providerId)
      ? new Set(builtins.get(providerId)!.getModels().map((m) => m.id))
      : undefined;
  const catalog = await buildCapabilityCatalog(agentDir, builtins);

  const seen = new Set<string>();
  const models: CustomModelEntry[] = [];
  for (const item of rawList) {
    let id: string | undefined;
    let name: string | undefined;
    let contextWindow: number | undefined;
    if (typeof item === "string") {
      id = normalizeRemoteModelId(item);
    } else if (isObject(item)) {
      id = normalizeRemoteModelId(item.id) ?? normalizeRemoteModelId(item.name);
      name = nonEmptyString(item.display_name) ?? nonEmptyString(item.displayName);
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
    if (excludedCatalogIds?.has(id)) continue;
    const caps = resolveDiscoveredCapabilities(item, id, catalog);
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

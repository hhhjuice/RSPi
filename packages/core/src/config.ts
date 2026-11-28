import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { getAgentDir, getProjectPaths } from "./paths.js";

const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1 });
const strings = Type.Array(text);
const count = Type.Integer({ minimum: 0 });

const rule = Type.Object({
  tool: text,
  action: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")]),
  paths: Type.Optional(strings),
}, closed);

const server = Type.Object({
  adapter: Type.Literal("http"),
  upload: Type.Optional(Type.Object({
    url: text,
    method: Type.Optional(text),
    body: Type.Optional(Type.Literal("raw")),
    receipt: Type.Object({ handle: text, companionUrl: Type.Optional(text) }, closed),
    maxBytes: Type.Optional(count),
  }, closed)),
  download: Type.Optional(Type.Object({ urlPattern: text, range: Type.Optional(Type.Boolean()) }, closed)),
  skipFields: Type.Optional(strings),
  handleTtlHours: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
}, closed);

export const TiandituStyleSchema = Type.Union([Type.Literal("img"), Type.Literal("vec")]);
export type TiandituStyle = Static<typeof TiandituStyleSchema>;

export const RspiConfigSchema = Type.Object({
  roles: Type.Object({
    vision: Type.Optional(text), compaction: Type.Optional(text), title: Type.Optional(text),
  }, closed),
  transfer: Type.Object({ servers: Type.Record(Type.String(), server) }, closed),
  permissions: Type.Object({
    rules: Type.Array(rule), bashAllowlist: strings, uploadConfirmBytes: count,
  }, closed),
  imageBudget: Type.Object({ keep: count, slack: count }, closed),
  memory: Type.Object({ reflectOnSessionEnd: Type.Boolean() }, closed),
  subagent: Type.Object({
    maxTasks: Type.Integer({ minimum: 1, maximum: 8 }),
    maxConcurrency: Type.Integer({ minimum: 1, maximum: 4 }),
  }, closed),
  limits: Type.Object({ geoIndexMaxPixels: Type.Integer({ minimum: 1 }) }, closed),
  web: Type.Object({ dataRoots: strings }, closed),
  map: Type.Object({
    tiandituToken: Type.Optional(text),
    tiandituStyle: TiandituStyleSchema,
  }, closed),
  language: text,
}, closed);

export type RspiConfig = Static<typeof RspiConfigSchema>;

export function defaultConfig(): RspiConfig {
  return {
    roles: {},
    transfer: { servers: {} },
    permissions: {
      rules: [],
      bashAllowlist: ["ls", "cat", "head", "gdalinfo", "file", "du"],
      uploadConfirmBytes: 524288000,
    },
    imageBudget: { keep: 3, slack: 3 },
    memory: { reflectOnSessionEnd: false },
    subagent: { maxTasks: 8, maxConcurrency: 4 },
    limits: { geoIndexMaxPixels: 16_000_000 },
    web: { dataRoots: [] },
    map: { tiandituStyle: "img" },
    language: "zh-CN",
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function merge(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) return override;
  const entries = Object.entries(override).map(([key, value]) => [
    key, Object.hasOwn(base, key) ? merge(base[key], value) : value,
  ]);
  return { ...base, ...Object.fromEntries(entries) };
}

export function isValidGlobalConfig(data: Record<string, unknown>): boolean {
  return Value.Check(RspiConfigSchema, merge(defaultConfig(), data));
}

export interface ConfigOptions {
  workspace: string;
  trusted?: boolean;
  agentDir?: string;
}

export function loadConfig({ workspace, trusted, agentDir = getAgentDir() }: ConfigOptions): {
  config: RspiConfig;
  errors: string[];
} {
  const files = [join(agentDir, "rspi.json")];
  if (trusted === true) files.push(getProjectPaths(workspace).configPath);
  const errors: string[] = [];
  let config = defaultConfig();
  for (const path of files) {
    try {
      const data: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
      if (!isObject(data)) throw new Error("配置文件必须包含 JSON 对象");
      let candidate = merge(config, data);
      if (!Value.Check(RspiConfigSchema, candidate)) {
        for (const error of Value.Errors(RspiConfigSchema, candidate)) {
          errors.push(`${path} ${error.instancePath} · ${error.message}`);
        }
        // A bad basemap preference must not invalidate the layer's permissions.
        if (!Object.hasOwn(data, "map")) continue;
        const { map: _map, ...rest } = data;
        candidate = merge(config, rest);
        if (!Value.Check(RspiConfigSchema, candidate)) continue;
      }
      if (isObject(data.web) && Object.hasOwn(data.web, "dataRoots")) {
        const base = path === files[0] ? agentDir : workspace;
        candidate.web.dataRoots = candidate.web.dataRoots.map(root => resolve(base, root));
      }
      config = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      errors.push(`${path} · ${String(error)}`);
    }
  }
  const runtimeRoots = process.env.RSPI_WEB_DATA_ROOTS;
  if (runtimeRoots !== undefined) {
    try {
      const roots: unknown = JSON.parse(runtimeRoots);
      if (!Array.isArray(roots) || !roots.every(root => typeof root === "string" && isAbsolute(root))) {
        throw new Error("数据根目录必须为绝对路径");
      }
      config.web.dataRoots = roots;
    } catch {
      errors.push("RSPI_WEB_DATA_ROOTS 格式错误");
      config.web.dataRoots = [];
    }
  }
  return { config, errors };
}

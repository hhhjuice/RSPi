import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { getAgentDir, getProjectPaths } from "./paths.js";

const closed = { additionalProperties: false } as const, text = Type.String({ minLength: 1 }), strings = Type.Array(text), count = Type.Integer({ minimum: 0 });
const rule = Type.Object({ tool: text, action: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")]), paths: Type.Optional(strings) }, closed);
export const TiandituStyleSchema = Type.Union([Type.Literal("img"), Type.Literal("vec")]);
export type TiandituStyle = Static<typeof TiandituStyleSchema>;
export const RspiConfigSchema = Type.Object({
  roles: Type.Object({ vision: Type.Optional(text), compaction: Type.Optional(text), title: Type.Optional(text) }, closed),
  permissions: Type.Object({ rules: Type.Array(rule), bashAllowlist: strings }, closed),
  imageBudget: Type.Object({ keep: count, slack: count }, closed), memory: Type.Object({ reflectOnSessionEnd: Type.Boolean() }, closed),
  subagent: Type.Object({ maxTasks: Type.Integer({ minimum: 1, maximum: 8 }), maxConcurrency: Type.Integer({ minimum: 1, maximum: 4 }) }, closed),
  limits: Type.Object({ geoIndexMaxPixels: Type.Integer({ minimum: 1 }) }, closed), web: Type.Object({ dataRoots: strings }, closed),
  map: Type.Object({ tiandituToken: Type.Optional(text), tiandituStyle: TiandituStyleSchema }, closed), language: text,
}, closed);
export type RspiConfig = Static<typeof RspiConfigSchema>;
export interface ConfigOptions { workspace: string; trusted?: boolean; agentDir?: string; }

const DEFAULTS: RspiConfig = { roles: {}, permissions: { rules: [], bashAllowlist: ["ls", "cat", "head", "gdalinfo", "file", "du"] }, imageBudget: { keep: 3, slack: 3 }, memory: { reflectOnSessionEnd: false }, subagent: { maxTasks: 8, maxConcurrency: 4 }, limits: { geoIndexMaxPixels: 16_000_000 }, web: { dataRoots: [] }, map: { tiandituStyle: "img" }, language: "zh-CN" };
export const defaultConfig = (): RspiConfig => structuredClone(DEFAULTS);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const merge = (a: unknown, b: unknown): unknown => (!isObj(a) || !isObj(b) ? b : { ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Object.hasOwn(a, k) ? merge(a[k], v) : v])) });
export const isValidGlobalConfig = (data: Record<string, unknown>): boolean => Value.Check(RspiConfigSchema, merge(defaultConfig(), data));

const cache = new Map<string, { sig: string; config: RspiConfig; errors: string[] }>();
const sigOf = (p: string) => { const s = statSync(p, { bigint: true, throwIfNoEntry: false }); return s ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "-"; };

export function loadConfig({ workspace, trusted, agentDir = getAgentDir() }: ConfigOptions): { config: RspiConfig; errors: string[] } {
  const files = trusted === true ? [join(agentDir, "rspi.json"), getProjectPaths(workspace).configPath] : [join(agentDir, "rspi.json")];
  const runtimeRoots = process.env.RSPI_WEB_DATA_ROOTS, key = `${files.join("\0")}\0${runtimeRoots === undefined ? "u" : "s:" + runtimeRoots}`, sig = files.map(sigOf).join("|"), hit = cache.get(key);
  if (hit?.sig === sig) return { config: structuredClone(hit.config), errors: [...hit.errors] };
  const errors: string[] = []; let config = defaultConfig();
  for (const path of files) {
    try {
      const data: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
      if (!isObj(data)) throw new Error("配置文件必须包含 JSON 对象");
      let cand = merge(config, data);
      if (!Value.Check(RspiConfigSchema, cand)) {
        for (const err of Value.Errors(RspiConfigSchema, cand)) errors.push(`${path} ${err.instancePath} · ${err.message}`);
        if (!Object.hasOwn(data, "map")) continue;
        const { map: _m, ...rest } = data; cand = merge(config, rest);
        if (!Value.Check(RspiConfigSchema, cand)) continue;
      }
      if (isObj(data.web) && Object.hasOwn(data.web, "dataRoots")) (cand as RspiConfig).web.dataRoots = (cand as RspiConfig).web.dataRoots.map((r) => resolve(path === files[0] ? agentDir : workspace, r));
      config = cand as RspiConfig;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${path} · ${String(e)}`); }
  }
  if (runtimeRoots !== undefined) {
    try {
      const roots: unknown = JSON.parse(runtimeRoots);
      if (!Array.isArray(roots) || !roots.every((r) => typeof r === "string" && isAbsolute(r))) throw new Error("数据根目录必须为绝对路径");
      config.web.dataRoots = roots;
    } catch { errors.push("RSPI_WEB_DATA_ROOTS 格式错误"); config.web.dataRoots = []; }
  }
  if (cache.size > 32) cache.clear();
  cache.set(key, { sig, config: structuredClone(config), errors: [...errors] });
  return { config, errors };
}
export const configFor = (ctx: { cwd: string; isProjectTrusted(): boolean }): RspiConfig => loadConfig({ workspace: ctx.cwd, trusted: ctx.isProjectTrusted() }).config;

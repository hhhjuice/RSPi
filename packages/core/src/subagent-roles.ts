import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const BUILTIN_SUBAGENT_NAMES = ["data-inspector", "rs-analyst", "reporter"] as const;
export type BuiltinSubagentName = (typeof BUILTIN_SUBAGENT_NAMES)[number];
export const SUBAGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, SUBAGENT_TOOL_RE = /^[a-zA-Z0-9_* -]+$/;
export const SUBAGENT_DEFAULT_MAX_TURNS = 30, SUBAGENT_MAX_TURNS_LIMIT = 200;
export interface SubagentRoleDefinition { name: string; description: string; tools: string[]; model?: string; maxTurns: number; prompt: string; }
export const isBuiltinSubagentName = (n: string): n is BuiltinSubagentName => (BUILTIN_SUBAGENT_NAMES as readonly string[]).includes(n);

export function normalizeSubagentTools(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? input.split(",") : [], out: string[] = [], seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") throw new Error("角色工具表达式无效");
    const t = item.trim(); if (!t) continue;
    if (!SUBAGENT_TOOL_RE.test(t)) throw new Error(`角色工具表达式无效：${t}`);
    if (!seen.has(t)) { seen.add(t); out.push(t); }
  }
  if (!out.length) throw new Error("角色至少需要配置一个可用工具");
  return out;
}

function validate(role: SubagentRoleDefinition, opts: { expected?: string; cap?: boolean } = {}): SubagentRoleDefinition {
  const name = role.name.trim(), tools = normalizeSubagentTools(role.tools), model = role.model?.trim() || undefined;
  if (!SUBAGENT_NAME_RE.test(name)) throw new Error("无效的角色名称");
  if (opts.expected !== undefined && name !== opts.expected) throw new Error(`角色文件无效 ${opts.expected}`);
  if (model && /[\r\n]/.test(model)) throw new Error("角色模型标识无效");
  if (!Number.isSafeInteger(role.maxTurns) || role.maxTurns < 1 || (opts.cap && role.maxTurns > SUBAGENT_MAX_TURNS_LIMIT))
    throw new Error(opts.cap ? `角色最大轮数需在 1 到 ${SUBAGENT_MAX_TURNS_LIMIT} 之间` : "角色最大轮数无效");
  const prompt = role.prompt.replace(/\r\n/g, "\n").trim();
  if (!prompt) throw new Error(opts.expected ? `角色文件无效 ${opts.expected}` : "角色系统提示词不能为空");
  return { name, description: role.description.trim(), tools, ...(model ? { model } : {}), maxTurns: role.maxTurns, prompt };
}

export function parseSubagentMarkdown(source: string, expectedName?: string): SubagentRoleDefinition {
  const { frontmatter: raw, body } = parseFrontmatter<Record<string, unknown>>(source);
  const f = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const maxTurns = f.maxTurns == null || (Array.isArray(f.maxTurns) && !f.maxTurns.length)
    ? SUBAGENT_DEFAULT_MAX_TURNS
    : typeof f.maxTurns === "boolean" ? Number.NaN : Number(f.maxTurns);
  return validate({ name: typeof f.name === "string" ? f.name : "", description: typeof f.description === "string" ? f.description : "", tools: normalizeSubagentTools(f.tools), model: typeof f.model === "string" ? f.model : undefined, maxTurns, prompt: body }, { expected: expectedName });
}

const fmtYaml = (v: string) => { const n = v.replace(/\r\n?/g, "\n"); return /^[a-zA-Z_][a-zA-Z0-9._/@*, -]*$/.test(n) && !/^(true|false|null|yes|no|on|off)$/i.test(n) ? n : JSON.stringify(n); };
export function serializeSubagentMarkdown(role: SubagentRoleDefinition): string {
  const r = validate(role, { cap: true });
  return ["---", `name: ${fmtYaml(r.name)}`, ...(r.description ? [`description: ${fmtYaml(r.description)}`] : []), `tools: ${fmtYaml(r.tools.join(","))}`, ...(r.model ? [`model: ${fmtYaml(r.model)}`] : []), `maxTurns: ${r.maxTurns}`, "---", r.prompt, ""].join("\n");
}

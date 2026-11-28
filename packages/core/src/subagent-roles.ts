import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const BUILTIN_SUBAGENT_NAMES = ["data-inspector", "rs-analyst", "reporter"] as const;
export type BuiltinSubagentName = (typeof BUILTIN_SUBAGENT_NAMES)[number];

export const SUBAGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const SUBAGENT_TOOL_RE = /^[a-zA-Z0-9_* -]+$/;
export const SUBAGENT_DEFAULT_MAX_TURNS = 30;
export const SUBAGENT_MAX_TURNS_LIMIT = 200;

export interface SubagentRoleDefinition {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  maxTurns: number;
  prompt: string;
}

export function isBuiltinSubagentName(name: string): name is BuiltinSubagentName {
  return (BUILTIN_SUBAGENT_NAMES as readonly string[]).includes(name);
}

export function normalizeSubagentTools(input: unknown): string[] {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(",")
      : [];
  const seen = new Set<string>();
  const tools: string[] = [];
  for (const item of rawList) {
    if (typeof item !== "string") {
      throw new Error("角色工具表达式无效");
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!SUBAGENT_TOOL_RE.test(trimmed)) {
      throw new Error(`角色工具表达式无效：${trimmed}`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      tools.push(trimmed);
    }
  }
  if (!tools.length) {
    throw new Error("角色至少需要配置一个可用工具");
  }
  return tools;
}

export function parseSubagentMarkdown(source: string, expectedName?: string): SubagentRoleDefinition {
  const { frontmatter: fields, body } = parseFrontmatter<Record<string, unknown>>(source);
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (!SUBAGENT_NAME_RE.test(name)) {
    throw new Error("无效的角色名称");
  }
  if (expectedName !== undefined && name !== expectedName) {
    throw new Error(`角色文件无效 ${expectedName}`);
  }
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  const tools = normalizeSubagentTools(fields.tools);
  const modelRaw = typeof fields.model === "string" ? fields.model.trim() : "";
  if (modelRaw && /[\r\n]/.test(modelRaw)) {
    throw new Error("角色模型标识无效");
  }
  const maxTurnsRaw =
    fields.maxTurns == null || (Array.isArray(fields.maxTurns) && fields.maxTurns.length === 0)
      ? SUBAGENT_DEFAULT_MAX_TURNS
      : Number(fields.maxTurns);
  if (!Number.isSafeInteger(maxTurnsRaw) || maxTurnsRaw < 1) {
    throw new Error("角色最大轮数无效");
  }
  const prompt = body.trim();
  if (!prompt) {
    throw new Error(expectedName ? `角色文件无效 ${expectedName}` : "角色系统提示词不能为空");
  }
  return {
    name,
    description,
    tools,
    ...(modelRaw ? { model: modelRaw } : {}),
    maxTurns: maxTurnsRaw,
    prompt,
  };
}

function formatYamlString(value: string): string {
  const normalized = value.replace(/\r\n?/g, "\n");
  // Keep ordinary role fields readable, but quote values YAML could interpret as another type.
  if (
    /^[a-zA-Z_][a-zA-Z0-9._/@*, -]*$/.test(normalized) &&
    !/^(true|false|null|yes|no|on|off)$/i.test(normalized)
  ) {
    return normalized;
  }
  return JSON.stringify(normalized);
}

export function serializeSubagentMarkdown(role: SubagentRoleDefinition): string {
  const name = role.name.trim();
  if (!SUBAGENT_NAME_RE.test(name)) {
    throw new Error("无效的角色名称");
  }
  const description = role.description.trim();
  const tools = normalizeSubagentTools(role.tools);
  const model = role.model?.trim() || undefined;
  if (model && /[\r\n]/.test(model)) {
    throw new Error("角色模型标识无效");
  }
  if (
    !Number.isSafeInteger(role.maxTurns) ||
    role.maxTurns < 1 ||
    role.maxTurns > SUBAGENT_MAX_TURNS_LIMIT
  ) {
    throw new Error(`角色最大轮数需在 1 到 ${SUBAGENT_MAX_TURNS_LIMIT} 之间`);
  }
  const prompt = role.prompt.replace(/\r\n/g, "\n").trim();
  if (!prompt) {
    throw new Error("角色系统提示词不能为空");
  }

  const lines = ["---", `name: ${formatYamlString(name)}`];
  if (description) {
    lines.push(`description: ${formatYamlString(description)}`);
  }
  lines.push(`tools: ${formatYamlString(tools.join(","))}`);
  if (model) {
    lines.push(`model: ${formatYamlString(model)}`);
  }
  lines.push(`maxTurns: ${role.maxTurns}`, "---", prompt, "");
  return lines.join("\n");
}

import type { SlashCommandItem } from "@rspi/protocol";

export interface ResolvedSlashCommand {
  name: string; title: string; description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
  mode: "execute" | "prefill"; argHint?: string;
}

const CURATED: readonly ResolvedSlashCommand[] = [
  { name: "compact", title: "压缩上下文", description: "提炼历史对话并释放窗口空间，可附带保留重点", source: "builtin", mode: "prefill", argHint: "[保留重点]" },
  { name: "plan", title: "规划模式", description: "切换只读分析与方案规划模式", source: "extension", mode: "execute" },
  { name: "memory", title: "项目记忆", description: "查看或编辑项目背景与经验笔记", source: "extension", mode: "prefill", argHint: "[project.md|datasets.md|lessons.md]" },
  { name: "yolo", title: "免审批模式", description: "切换自动放行工具操作", source: "extension", mode: "execute" },
];

export function mergeSlashCommands(dynamic: readonly SlashCommandItem[]): ResolvedSlashCommand[] {
  const seen = new Set(CURATED.map((c) => c.name));
  const out = [...CURATED];
  for (const item of dynamic) {
    if (!item.name || seen.has(item.name)) continue;
    seen.add(item.name);
    out.push({
      name: item.name,
      title: item.name.startsWith("skill:") ? item.name.slice(6) : item.name,
      description: item.description?.trim() || (item.source === "skill" ? "调用扩展技能" : item.source === "prompt" ? "插入提示词模板" : "运行扩展命令"),
      source: item.source, mode: "prefill",
    });
  }
  return out;
}

export function filterSlashCommands(commands: readonly ResolvedSlashCommand[], query: string): ResolvedSlashCommand[] {
  const q = query.trim().toLowerCase();
  return q ? commands.filter((c) => c.name.toLowerCase().includes(q) || c.title.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) : [...commands];
}

export const extractSlashQuery = (text: string): string | null => (!text.startsWith("/") || /[\s\n]/.test(text) ? null : text.slice(1));

export function parseCompactCommand(text: string): { matched: true; customInstructions?: string } | { matched: false } {
  const m = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return { matched: false };
  const customInstructions = m[1]?.trim();
  return { matched: true, ...(customInstructions ? { customInstructions } : {}) };
}

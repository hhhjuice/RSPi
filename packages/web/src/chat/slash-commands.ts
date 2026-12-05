import type { SlashCommandItem } from "@rspi/protocol";

export interface ResolvedSlashCommand {
  name: string;
  title: string;
  description: string;
  source: "builtin" | "extension" | "prompt" | "skill";
  mode: "execute" | "prefill";
  argHint?: string;
}

const CURATED_COMMANDS: readonly ResolvedSlashCommand[] = [
  {
    name: "compact",
    title: "压缩上下文",
    description: "提炼历史对话并释放窗口空间，可附带保留重点",
    source: "builtin",
    mode: "prefill",
    argHint: "[保留重点]",
  },
  {
    name: "plan",
    title: "规划模式",
    description: "切换只读分析与方案规划模式",
    source: "extension",
    mode: "execute",
  },
  {
    name: "todos",
    title: "计划进度",
    description: "查看当前分析计划的步骤状态",
    source: "extension",
    mode: "execute",
  },
  {
    name: "memory",
    title: "项目记忆",
    description: "查看或编辑项目背景与经验笔记",
    source: "extension",
    mode: "prefill",
    argHint: "[project.md|datasets.md|lessons.md]",
  },
  {
    name: "export",
    title: "导出清单",
    description: "导出当前任务的成果与产物清单",
    source: "extension",
    mode: "execute",
  },
  {
    name: "yolo",
    title: "免审批模式",
    description: "切换自动放行工具操作",
    source: "extension",
    mode: "execute",
  },
];

const CURATED_MAP = new Map(CURATED_COMMANDS.map((cmd) => [cmd.name, cmd]));

export function mergeSlashCommands(dynamic: readonly SlashCommandItem[]): ResolvedSlashCommand[] {
  const seen = new Set<string>();
  const result: ResolvedSlashCommand[] = [];

  for (const cmd of CURATED_COMMANDS) {
    seen.add(cmd.name);
    result.push(cmd);
  }

  for (const item of dynamic) {
    if (!item.name || seen.has(item.name)) continue;
    seen.add(item.name);
    const curated = CURATED_MAP.get(item.name);
    if (curated) {
      result.push(curated);
    } else {
      result.push({
        name: item.name,
        title: item.name.startsWith("skill:") ? item.name.slice(6) : item.name,
        description:
          item.description?.trim() ||
          (item.source === "skill" ? "调用扩展技能" : item.source === "prompt" ? "插入提示词模板" : "运行扩展命令"),
        source: item.source,
        mode: "prefill",
      });
    }
  }

  return result;
}

export function filterSlashCommands(
  commands: readonly ResolvedSlashCommand[],
  query: string,
): ResolvedSlashCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  return commands.filter(
    (cmd) =>
      cmd.name.toLowerCase().includes(q) ||
      cmd.title.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q),
  );
}

/** Returns the filter query if text is a leading single-token slash command draft (e.g. "/", "/co"). */
export function extractSlashQuery(text: string): string | null {
  if (!text.startsWith("/") || text.includes("\n")) return null;
  if (/\s/.test(text)) return null;
  return text.slice(1);
}

export function parseCompactCommand(text: string): { matched: true; customInstructions?: string } | { matched: false } {
  const match = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return { matched: false };
  const instructions = match[1]?.trim();
  return { matched: true, ...(instructions ? { customInstructions: instructions } : {}) };
}

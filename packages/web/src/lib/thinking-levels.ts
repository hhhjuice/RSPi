import type { ThinkingLevel } from "@rspi/protocol";

export const THINKING_LEVEL_META: Record<ThinkingLevel, { label: string; shortLabel: string; hint: string }> = {
  off: { label: "关闭", shortLabel: "关", hint: "直接输出，不启用思考过程" },
  minimal: { label: "极低", shortLabel: "极低", hint: "极简思考，响应最快" },
  low: { label: "低", shortLabel: "低", hint: "轻量推理，兼顾速度与准确度" },
  medium: { label: "中", shortLabel: "中", hint: "平衡推理深度与响应时间" },
  high: { label: "高", shortLabel: "高", hint: "深度推理，适合复杂遥感分析" },
  xhigh: { label: "极高", shortLabel: "极高", hint: "更充分的多步推理与核验" },
  max: { label: "最大", shortLabel: "最大", hint: "最大推理深度" },
};

export const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function formatThinkingLevel(level: ThinkingLevel | undefined): string {
  if (!level) return "";
  return THINKING_LEVEL_META[level]?.label ?? level;
}

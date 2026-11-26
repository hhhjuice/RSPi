import type { ComponentType } from "react";
import { DefaultToolCard, type ToolCardProps } from "./default-tool-card";

import { DispatchCard, InspectCard, McpCard, PlanCard, StageCard, ViewCard } from "./domain-tool-cards";

export type { ToolCardProps };

export type ToolCardMatcher = string | RegExp | ((toolName: string) => boolean);

interface RegistryEntry {
  matcher: ToolCardMatcher;
  renderer: ComponentType<ToolCardProps>;
}

const entries: RegistryEntry[] = [
  { matcher: "geo_view", renderer: ViewCard },
  { matcher: "geo_inspect", renderer: InspectCard },
  { matcher: "dispatch", renderer: DispatchCard },
  { matcher: /^plan_/, renderer: PlanCard },
  { matcher: "asset_stage", renderer: StageCard },
  { matcher: /^mcp__/, renderer: McpCard },
];

function matches(matcher: ToolCardMatcher, toolName: string): boolean {
  if (typeof matcher === "string") return matcher === toolName;
  if (matcher instanceof RegExp) return matcher.test(toolName);
  return matcher(toolName);
}

/**
 * 注册按工具名匹配的专用工具卡片渲染器（后注册优先）。
 * 返回注销函数，便于阶段 3 模块加载或单元测试清理。
 */
export function registerToolCard(
  matcher: ToolCardMatcher,
  renderer: ComponentType<ToolCardProps>,
): () => void {
  const entry: RegistryEntry = { matcher, renderer };
  entries.push(entry);
  return () => {
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
  };
}

export function getToolCardRenderer(toolName: string): ComponentType<ToolCardProps> {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (matches(entries[i].matcher, toolName)) return entries[i].renderer;
  }
  return DefaultToolCard;
}

export function ToolCardHost(props: ToolCardProps) {
  const Renderer = getToolCardRenderer(props.toolCall.name);
  return <Renderer {...props} />;
}

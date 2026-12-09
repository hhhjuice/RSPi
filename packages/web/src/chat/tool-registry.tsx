import type { ComponentType } from "react";
import { DefaultToolCard, type ToolCardProps } from "./default-tool-card";
import { DispatchCard, InspectCard, McpCard, PlanCard, ViewCard } from "./domain-tool-cards";

export type { ToolCardProps };
export type ToolCardMatcher = string | RegExp | ((toolName: string) => boolean);

const entries: Array<{ matcher: ToolCardMatcher; renderer: ComponentType<ToolCardProps> }> = [
  { matcher: "geo_view", renderer: ViewCard },
  { matcher: "geo_inspect", renderer: InspectCard },
  { matcher: "dispatch", renderer: DispatchCard },
  { matcher: /^plan_/, renderer: PlanCard },
  { matcher: /^mcp__/, renderer: McpCard },
];

const matches = (m: ToolCardMatcher, name: string) =>
  typeof m === "string" ? m === name : m instanceof RegExp ? m.test(name) : m(name);

export function registerToolCard(matcher: ToolCardMatcher, renderer: ComponentType<ToolCardProps>): () => void {
  const entry = { matcher, renderer };
  entries.push(entry);
  return () => { const i = entries.indexOf(entry); if (i >= 0) entries.splice(i, 1); };
}

export function getToolCardRenderer(toolName: string): ComponentType<ToolCardProps> {
  for (let i = entries.length - 1; i >= 0; i -= 1) if (matches(entries[i].matcher, toolName)) return entries[i].renderer;
  return DefaultToolCard;
}

export function ToolCardHost(props: ToolCardProps) {
  const Renderer = getToolCardRenderer(props.toolCall.name);
  return <Renderer {...props} />;
}

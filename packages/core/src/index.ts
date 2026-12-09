import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plan, PlanStep, SessionEntry } from "@rspi/protocol";
import { Type } from "typebox";

export * from "./paths.js";
export * from "./config.js";
export * from "./db/index.js";
export * from "./registry/index.js";
export * from "./policy.js";
export * from "./tool-catalog.js";
export * from "./subagent-roles.js";

export const stringEnum = <const T extends readonly string[]>(values: T) => Type.Unsafe<T[number]>({ type: "string", enum: [...values] });
export const toolJson = <T>(details: T, text = JSON.stringify(details)) => ({ content: [{ type: "text" as const, text }], details });
export const depsSatisfied = (plan: Pick<Plan, "steps">, step: Pick<PlanStep, "dependsOn">): boolean =>
  step.dependsOn.every((id) => plan.steps.some((s) => s.id === id && (s.status === "done" || s.status === "skipped")));

export function findLastCustomEntry<T>(entries: readonly SessionEntry[], customType: string, predicate?: (data: T, entry: Extract<SessionEntry, { type: "custom" }>) => boolean) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === "custom" && e.customType === customType && (!predicate || predicate(e.data as T, e))) return { entry: e, data: e.data as T };
  }
}

let cachedPath: string | undefined, cachedText: string | undefined;
export function resolveBuiltinSystemPrompt(entry = process.argv[1], useCache = true): { path?: string; prompt?: string; error?: string } {
  if (!entry) return { error: "无法定位内置系统提示词路径" };
  let res = entry; try { res = realpathSync(entry); } catch { /* virtual */ }
  const path = join(dirname(res), "SYSTEM.md");
  if (useCache && cachedPath === path && cachedText !== undefined) return { path, prompt: cachedText };
  try {
    const content = readFileSync(path, "utf8").trim(); if (!content) return { path, error: `内置系统提示词为空：${path}` };
    if (useCache) { cachedPath = path; cachedText = content; } return { path, prompt: content };
  } catch (e) { return { path, error: `无法读取内置系统提示词 ${path}：${e instanceof Error ? e.message : String(e)}` }; }
}

import { isAbsolute, matchesGlob, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import type { RspiConfig } from "./config.js";
import { canonicalTarget, childStepDir, containsPath } from "./registry/paths.js";

export type PermissionAction = "allow" | "ask" | "deny";
type ToolHints = { readOnlyHint?: boolean; destructiveHint?: boolean };

function workspacePath(cwd: string, value: string): string | undefined {
  if (!value || value.startsWith("~") || value.includes("\0")) return;
  try {
    return canonicalTarget(resolve(realpathSync(cwd), value));
  } catch {
    return;
  }
}

// Parse literal shell words, including quoted spaces. Expansion and shell syntax
// leave the allowlist before tokenization, even if they appear inside quotes.
function literalWords(command: string): string[] | undefined {
  if (/[;&|`$()<>\r\n*?\[\]{}!#~]/.test(command)) return;
  const words: string[] = [];
  let quote = "",
    word = "",
    started = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      if (++i >= command.length) return;
      if (quote === '"' && !['"', "\\"].includes(command[i])) word += "\\";
      word += command[i];
      started = true;
    } else if (quote) {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === " " || ch === "\t") {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return;
  if (started) words.push(word);
  return words;
}

export function bashAllowed(cwd: string, command: string, allowlist: readonly string[]): boolean {
  const words = literalWords(command);
  if (!words?.length || !allowlist.includes(words[0])) return false;
  const root = realpathSync(cwd);
  return words.slice(1).every((arg) => {
    if (arg.startsWith("-") && !arg.includes("=")) return !arg.includes("/") && !arg.includes("\\");
    const value = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
    const path = workspacePath(root, value);
    return !!path && containsPath(root, path);
  });
}

// Match Pi's write/edit path normalization before applying policy, including
// its @ references, file URLs, home expansion and Unicode space conversion.
function piFilePath(cwd: string, input: string) {
  let path = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  try {
    if (path.startsWith("file://")) path = fileURLToPath(path);
    else if (
      path === "~" ||
      path.startsWith("~/") ||
      (process.platform === "win32" && path.startsWith("~\\"))
    ) {
      path = resolve(homedir(), path.slice(2));
    } else if (process.platform === "win32" && path.startsWith("/")) return;
    return workspacePath(cwd, path);
  } catch {
    return;
  }
}

export function permissionFor(
  cwd: string,
  tool: string,
  input: Record<string, unknown>,
  config: RspiConfig,
  annotations?: ToolHints,
  yolo = false,
): PermissionAction {
  const root = realpathSync(cwd);
  const path = typeof input.path === "string" ? piFilePath(root, input.path) : undefined;
  if (process.env.RSPI_SUBAGENT === "1") {
    if (tool === "write" || tool === "edit") {
      try {
        if (!path || !containsPath(childStepDir(cwd), path)) return "deny";
      } catch {
        return "deny";
      }
    }
    if (
      tool === "powershell" ||
      (tool === "bash" &&
        !(
          typeof input.command === "string" &&
          bashAllowed(root, input.command, config.permissions.bashAllowlist)
        ))
    )
      return "deny";
  } else if (yolo) return "allow";
  const rules = config.permissions.rules;
  const matchesPath = (patterns?: string[]) =>
    !patterns ||
    (!!path &&
      patterns.some((pattern) => {
        const candidate = isAbsolute(pattern) ? path : relative(root, path);
        return (
          matchesGlob(candidate, pattern.replace(/^\.\//, "")) &&
          (isAbsolute(pattern) || containsPath(root, path))
        );
      }));
  const matched =
    rules.find((r) => r.tool === tool && matchesPath(r.paths)) ??
    rules.find((r) => matchesGlob(tool, r.tool) && matchesPath(r.paths));
  if (matched) return matched.action;
  if (tool.startsWith("mcp__")) {
    if (annotations?.readOnlyHint) return "allow";
    if (annotations?.destructiveHint) return "ask";
  }
  if (tool === "bash")
    return typeof input.command === "string" &&
      bashAllowed(root, input.command, config.permissions.bashAllowlist)
      ? "allow"
      : "ask";
  if (tool === "powershell") return "ask";
  if (tool === "write" || tool === "edit") return path && containsPath(root, path) ? "allow" : "ask";
  return "allow";
}

export async function confirmPermission(
  ctx: {
    hasUI: boolean;
    ui: { confirm(title: string, message: string, options: { blockedKind: "permission" }): Promise<boolean> };
  },
  message: string,
): Promise<boolean> {
  return (
    ctx.hasUI &&
    process.env.RSPI_SUBAGENT !== "1" &&
    (await ctx.ui.confirm("RSPi 权限审批", message, { blockedKind: "permission" }))
  );
}

const bypassSessions = new WeakSet<object>();
const planningSessions = new WeakSet<object>();

const planningTools = new Set([
  "read", "grep", "find", "ls", "tool_search", "codemode",
  "asset_list", "asset_info", "geo_inspect", "geo_view", "geo_band_stats", "geo_coords",
  "geo_vector_measure", "geo_vector_relate", "memory_view", "memory_search",
  "plan_create", "plan_ready", "plan_update",
]);
const mcpResourceTools = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

export function planningAllowsTool(
  cwd: string,
  tool: string,
  input: Record<string, unknown>,
  config: RspiConfig,
  hints?: ToolHints,
): boolean {
  if (tool.startsWith("mcp__") || mcpResourceTools.has(tool))
    return hints?.readOnlyHint === true && hints.destructiveHint !== true;
  if (tool === "bash")
    return typeof input.command === "string" && bashAllowed(cwd, input.command, config.permissions.bashAllowlist);
  if (tool === "geo_vector_io") return input.write !== true;
  return planningTools.has(tool);
}

export function setSessionPlanningReadOnly(session: object, enabled: boolean): void {
  if (enabled) planningSessions.add(session);
  else planningSessions.delete(session);
}

export function sessionPlanningReadOnly(session: object): boolean {
  return planningSessions.has(session);
}

export function setSessionYolo(session: object, enabled: boolean) {
  if (enabled) bypassSessions.add(session);
  else bypassSessions.delete(session);
}

export function sessionYolo(session: object) {
  return process.env.RSPI_SUBAGENT !== "1" && bypassSessions.has(session);
}

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, matchesGlob, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RspiConfig } from "./config.js";
import { canonicalTarget, childStepDir, containsPath } from "./paths.js";

export type PermissionAction = "allow" | "ask" | "deny";
type ToolHints = { readOnlyHint?: boolean; destructiveHint?: boolean };

const workspacePath = (cwd: string, val: string) => { if (!val || val.startsWith("~") || val.includes("\0")) return; try { return canonicalTarget(resolve(realpathSync(cwd), val)); } catch { return; } };

function literalWords(cmd: string): string[] | undefined {
  if (/[;&|`$()<>\r\n*?\[\]{}!#~]/.test(cmd)) return;
  const words: string[] = []; let q = "", w = "", started = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "\\" && q !== "'") { if (++i >= cmd.length) return; if (q === '"' && cmd[i] !== '"' && cmd[i] !== "\\") w += "\\"; w += cmd[i]; started = true; }
    else if (q) { if (ch === q) q = ""; else w += ch; }
    else if (ch === "'" || ch === '"') { q = ch; started = true; }
    else if (ch === " " || ch === "\t") { if (started) words.push(w); w = ""; started = false; }
    else { w += ch; started = true; }
  }
  if (q) return; if (started) words.push(w); return words;
}

export function bashAllowed(cwd: string, command: string, allowlist: readonly string[]): boolean {
  const words = literalWords(command); if (!words?.length || !allowlist.includes(words[0])) return false;
  const root = realpathSync(cwd);
  return words.slice(1).every((arg) => (arg.startsWith("-") && !arg.includes("=") ? !arg.includes("/") && !arg.includes("\\") : (() => { const p = workspacePath(root, arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg); return !!p && containsPath(root, p); })()));
}

function piFilePath(cwd: string, input: string): string | undefined {
  let p = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  try {
    if (p.startsWith("file://")) p = fileURLToPath(p);
    else if (p === "~" || p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) p = resolve(homedir(), p.slice(2));
    else if (process.platform === "win32" && p.startsWith("/")) return;
    return workspacePath(cwd, p);
  } catch { return; }
}

export function permissionFor(cwd: string, tool: string, input: Record<string, unknown>, config: RspiConfig, hints?: ToolHints, yolo = false): PermissionAction {
  const root = realpathSync(cwd), path = typeof input.path === "string" ? piFilePath(root, input.path) : undefined;
  const cmdOk = () => typeof input.command === "string" && bashAllowed(root, input.command, config.permissions.bashAllowlist);
  if (process.env.RSPI_SUBAGENT === "1") {
    if (tool === "write" || tool === "edit") try { if (!path || !containsPath(childStepDir(cwd), path)) return "deny"; } catch { return "deny"; }
    if (tool === "powershell" || (tool === "bash" && !cmdOk())) return "deny";
  } else if (yolo) return "allow";
  const matchP = (pats?: string[]) => !pats || (!!path && pats.some((pat) => matchesGlob(isAbsolute(pat) ? path : relative(root, path), pat.replace(/^\.\//, "")) && (isAbsolute(pat) || containsPath(root, path))));
  const rules = config.permissions.rules, hit = rules.find((r) => r.tool === tool && matchP(r.paths)) ?? rules.find((r) => matchesGlob(tool, r.tool) && matchP(r.paths));
  if (hit) return hit.action;
  if (tool.startsWith("mcp__")) { if (hints?.destructiveHint) return "ask"; if (hints?.readOnlyHint) return "allow"; }
  if (tool === "bash") return cmdOk() ? "allow" : "ask";
  if (tool === "powershell") return "ask";
  return (tool === "write" || tool === "edit") && !(path && containsPath(root, path)) ? "ask" : "allow";
}

export const confirmPermission = async (ctx: { hasUI: boolean; ui: { confirm(t: string, m: string, o: { blockedKind: "permission" }): Promise<boolean> } }, msg: string) =>
  ctx.hasUI && process.env.RSPI_SUBAGENT !== "1" && (await ctx.ui.confirm("RSPi 权限审批", msg, { blockedKind: "permission" }));

const flags = new WeakMap<object, { yolo?: boolean; plan?: boolean }>();
const setF = (s: object, k: "yolo" | "plan", v: boolean): void => { flags.set(s, { ...flags.get(s), [k]: v }); };
export const setSessionPlanningReadOnly = (s: object, on: boolean) => setF(s, "plan", on);
export const sessionPlanningReadOnly = (s: object) => !!flags.get(s)?.plan;
export const setSessionYolo = (s: object, on: boolean) => setF(s, "yolo", on);
export const sessionYolo = (s: object) => process.env.RSPI_SUBAGENT !== "1" && !!flags.get(s)?.yolo;

const planOk = new Set(["read", "grep", "find", "ls", "tool_search", "codemode", "asset_list", "asset_info", "geo_inspect", "geo_view", "geo_band_stats", "geo_coords", "geo_vector_measure", "geo_vector_relate", "memory_view", "memory_search", "plan_create", "plan_ready", "plan_update"]);
const mcpRes = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
export const planningAllowsTool = (cwd: string, tool: string, input: Record<string, unknown>, config: RspiConfig, hints?: ToolHints) =>
  tool.startsWith("mcp__") || mcpRes.has(tool) ? hints?.readOnlyHint === true && hints.destructiveHint !== true
  : tool === "bash" ? typeof input.command === "string" && bashAllowed(cwd, input.command, config.permissions.bashAllowlist)
  : tool === "geo_vector_io" ? input.write !== true : planOk.has(tool);

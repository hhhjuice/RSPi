import { basename, join } from "node:path";
import { loadConfig } from "@rspi/core";

export interface AutoTitleRequest {
  agentDir: string; cwd: string; model?: { provider: string; modelId: string };
  userText: string; files?: readonly string[]; hasImages?: boolean; signal?: AbortSignal;
}
export type SessionTitleGenerator = (request: AutoTitleRequest) => Promise<string | null>;

const PROMPT = "你是对话标题生成助手。请根据用户的第一条消息识别其核心意图，生成一个简短、清晰的会话标题。\n要求：\n1. 优先使用与用户消息相同的语言（中文建议 4～14 个字，英文建议 2～6 个词）。\n2. 只输出标题本身，不要包含引号、书名号、序号、前缀（如“标题：”）或句末标点。\n3. 聚焦核心任务或主题，省略“帮我”“请问”“能不能”等客套词。";
const WRAPPERS: readonly [string, string][] = [["**", "**"], ["__", "__"], ['"', '"'], ["'", "'"], ["`", "`"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ["《", "》"], ["【", "】"]];
const trunc = (s: string, max: number) => { const c = Array.from(s); return c.length <= max ? s : c.slice(0, max).join(""); };

export function buildTitleUserPrompt(i: { userText: string; files?: readonly string[]; hasImages?: boolean }): string | null {
  const parts: string[] = [];
  if (i.userText.trim()) parts.push(trunc(i.userText.trim(), 600));
  const names = (i.files ?? []).slice(0, 5).map((f) => basename(f)).filter(Boolean);
  if (names.length) parts.push(`附带文件：${names.join("、")}`);
  if (i.hasImages && !parts.length) parts.push("附带图片，请求查看并分析");
  return parts.length ? `用户首条消息：\n${parts.join("\n")}` : null;
}

export function sanitizeSessionTitle(raw: string): string | null {
  const first = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/gi, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!first) return null;
  let s = first.replace(/^(?:(?:会话|对话)?标题|title)\s*[:：]\s*/i, "").replace(/^(?:#+\s*|[-*•]\s*|\d+[.)、]\s*)/, "").trim();
  for (let changed = true; changed && s.length >= 2;) {
    changed = false;
    const t = s.replace(/[。．.!！?？,，;；:：]+$/u, "").trim();
    if (t !== s) { s = t; changed = true; }
    for (const [o, c] of WRAPPERS) if (s.startsWith(o) && s.endsWith(c) && s.length > o.length + c.length) { s = s.slice(o.length, -c.length).trim(); changed = true; }
  }
  s = s.replace(/\s+/g, " ").replace(/[。．.!！?？,，;；:：]+$/u, "").trim();
  return !s || s === "新对话" ? null : trunc(s, 36).trim() || null;
}

export async function defaultGenerateSessionTitle(req: AutoTitleRequest): Promise<string | null> {
  const prompt = buildTitleUserPrompt(req);
  if (!prompt || req.signal?.aborted) return null;
  try {
    const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({ authPath: join(req.agentDir, "auth.json"), modelsPath: join(req.agentDir, "models.json"), allowModelNetwork: false });
    const cands: Array<{ provider: string; modelId: string }> = [];
    const push = (p?: string, m?: string) => { if (p && m && !cands.some((c) => c.provider === p && c.modelId === m)) cands.push({ provider: p, modelId: m }); };
    const role = loadConfig({ workspace: req.cwd, agentDir: req.agentDir }).config.roles.title?.trim();
    if (role && role.indexOf("/") > 0) push(role.slice(0, role.indexOf("/")), role.slice(role.indexOf("/") + 1));
    push(req.model?.provider, req.model?.modelId);
    const gs = SettingsManager.create(req.cwd, req.agentDir, { projectTrusted: false }).getGlobalSettings();
    push(gs.defaultProvider, gs.defaultModel);
    let model: ReturnType<typeof runtime.getModel>;
    for (const c of cands) { const f = runtime.getModel(c.provider, c.modelId); if (f && await runtime.checkAuth(c.provider, { signal: req.signal })) { model = f; break; } }
    if (!model || req.signal?.aborted) return null;
    const timeout = AbortSignal.timeout(30_000);
    const res = await runtime.completeSimple(model, { systemPrompt: PROMPT, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
      { cacheRetention: "none", disableContinuation: true, signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout });
    if (res.stopReason === "aborted") return null;
    if (res.stopReason === "error") { console.warn(`RSPi 自动命名失败 (${model.provider}/${model.id}): ${res.errorMessage ?? "未知错误"}`); return null; }
    const title = sanitizeSessionTitle(res.content.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n"));
    if (!title) console.warn(`RSPi 自动命名未提取到有效标题 (${model.provider}/${model.id}, stopReason=${res.stopReason})`);
    return title;
  } catch (e) {
    if (!req.signal?.aborted) console.warn(`RSPi 自动命名异常: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

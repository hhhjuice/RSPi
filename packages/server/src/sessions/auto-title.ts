import { basename, join } from "node:path";
import { loadConfig } from "@rspi/core";

export interface AutoTitleRequest {
  agentDir: string;
  cwd: string;
  model?: { provider: string; modelId: string };
  userText: string;
  files?: readonly string[];
  attachments?: readonly string[];
  hasImages?: boolean;
  signal?: AbortSignal;
}

export type SessionTitleGenerator = (request: AutoTitleRequest) => Promise<string | null>;

const MAX_INPUT_CHARS = 600;
const MAX_TITLE_CHARS = 36;
const TITLE_TIMEOUT_MS = 30_000;

const TITLE_SYSTEM_PROMPT = [
  "你是对话标题生成助手。请根据用户的第一条消息识别其核心意图，生成一个简短、清晰的会话标题。",
  "要求：",
  "1. 优先使用与用户消息相同的语言（中文建议 4～14 个字，英文建议 2～6 个词）。",
  "2. 只输出标题本身，不要包含引号、书名号、序号、前缀（如“标题：”）或句末标点。",
  "3. 聚焦核心任务或主题，省略“帮我”“请问”“能不能”等客套词。",
].join("\n");

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

export function buildTitleUserPrompt(input: {
  userText: string;
  files?: readonly string[];
  attachments?: readonly string[];
  hasImages?: boolean;
}): string | null {
  const parts: string[] = [];
  const trimmed = input.userText.trim();
  if (trimmed) {
    parts.push(truncateCodePoints(trimmed, MAX_INPUT_CHARS));
  }
  if (input.files && input.files.length > 0) {
    const names = input.files.slice(0, 5).map((file) => basename(file)).filter(Boolean);
    if (names.length > 0) parts.push(`附带文件：${names.join("、")}`);
  }
  if (input.attachments && input.attachments.length > 0) {
    parts.push(`引用资产：${input.attachments.slice(0, 5).join("、")}`);
  }
  if (input.hasImages && parts.length === 0) {
    parts.push("附带图片，请求查看并分析");
  }
  if (parts.length === 0) return null;
  return `用户首条消息：\n${parts.join("\n")}`;
}

export function sanitizeSessionTitle(raw: string): string | null {
  const withoutThink = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
  if (!withoutThink) return null;

  const firstLine = withoutThink
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^(?:(?:会话|对话)?标题|title)\s*[:：]\s*/i, "")
    .replace(/^(?:#+\s*|[-*•]\s*|\d+[.)、]\s*)/, "")
    .trim();

  // 反复去除成对的外层引号、书名号或 Markdown 加粗/代码包裹
  const pairs: readonly [string, string][] = [
    ["**", "**"],
    ["__", "__"],
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["《", "》"],
    ["【", "】"],
  ];
  let unwrapped = true;
  while (unwrapped && cleaned.length >= 2) {
    unwrapped = false;
    const withoutTrail = cleaned.replace(/[。．.!！?？,，;；:：]+$/u, "").trim();
    if (withoutTrail !== cleaned) {
      cleaned = withoutTrail;
      unwrapped = true;
    }
    for (const [open, close] of pairs) {
      if (cleaned.startsWith(open) && cleaned.endsWith(close) && cleaned.length > open.length + close.length) {
        cleaned = cleaned.slice(open.length, cleaned.length - close.length).trim();
        unwrapped = true;
      }
    }
  }

  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/[。．.!！?？,，;；:：]+$/u, "")
    .trim();

  if (!cleaned || cleaned === "新对话") return null;
  return truncateCodePoints(cleaned, MAX_TITLE_CHARS).trim() || null;
}

export async function defaultGenerateSessionTitle(request: AutoTitleRequest): Promise<string | null> {
  const prompt = buildTitleUserPrompt(request);
  if (!prompt) return null;
  if (request.signal?.aborted) return null;

  try {
    const { ModelRuntime, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({
      authPath: join(request.agentDir, "auth.json"),
      modelsPath: join(request.agentDir, "models.json"),
      allowModelNetwork: false,
    });

    const candidates: Array<{ provider: string; modelId: string }> = [];
    const pushCandidate = (provider: string, modelId: string) => {
      if (!provider || !modelId) return;
      if (!candidates.some((c) => c.provider === provider && c.modelId === modelId)) {
        candidates.push({ provider, modelId });
      }
    };
    const configuredTitleRole = loadConfig({ workspace: request.cwd, agentDir: request.agentDir }).config.roles.title?.trim();
    if (configuredTitleRole) {
      const split = configuredTitleRole.indexOf("/");
      if (split > 0) {
        pushCandidate(configuredTitleRole.slice(0, split), configuredTitleRole.slice(split + 1));
      }
    }
    if (request.model?.provider && request.model?.modelId) {
      pushCandidate(request.model.provider, request.model.modelId);
    }
    const globalSettings = SettingsManager.create(request.cwd, request.agentDir, { projectTrusted: false }).getGlobalSettings();
    if (globalSettings.defaultProvider && globalSettings.defaultModel) {
      pushCandidate(globalSettings.defaultProvider, globalSettings.defaultModel);
    }

    let targetModel: ReturnType<typeof runtime.getModel>;
    for (const candidate of candidates) {
      const found = runtime.getModel(candidate.provider, candidate.modelId);
      if (!found) continue;
      const auth = await runtime.checkAuth(candidate.provider, { signal: request.signal });
      if (auth) {
        targetModel = found;
        break;
      }
    }
    if (!targetModel || request.signal?.aborted) return null;

    const timeoutSignal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;

    // 遵循 Pi 自身摘要调用方式：不强设 temperature 和过小 maxTokens，
    // 避免推理/思考模型因拒参（HTTP 400）或思考耗尽 token 预算导致返回空正文。
    const response = await runtime.completeSimple(
      targetModel,
      {
        systemPrompt: TITLE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
      },
      {
        cacheRetention: "none",
        disableContinuation: true,
        signal,
      },
    );

    if (response.stopReason === "aborted") {
      return null;
    }
    if (response.stopReason === "error") {
      console.warn(
        `RSPi 自动命名失败 (${targetModel.provider}/${targetModel.id}): ${response.errorMessage ?? "未知错误"}`,
      );
      return null;
    }

    const text = response.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");

    const title = sanitizeSessionTitle(text);
    if (!title) {
      console.warn(
        `RSPi 自动命名未提取到有效标题 (${targetModel.provider}/${targetModel.id}, stopReason=${response.stopReason})`,
      );
    }
    return title;
  } catch (error) {
    if (!request.signal?.aborted) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`RSPi 自动命名异常: ${msg}`);
    }
    return null;
  }
}

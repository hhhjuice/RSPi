// Per user request. Never change Pi's active tools or the next request's prompt.
import { createHash } from "node:crypto";

const dora = name => name.startsWith("mcp__dora_");
export const evidenceTool = "mcp__dora_review__review_evidence";
const building = name => [
  "review_select", "review_preflight", "review_prepare", "review_execute",
  evidenceTool, "mcp__dora_perception__seg_building_damage",
  "mcp__dora_perception__seg_building_damage_opt_sar",
].includes(name);

// Object key order is irrelevant. Array order, including point order, matters.
function fingerprint(value) {
  const canonical = JSON.stringify(value, (_, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
  return createHash("sha256").update(canonical).digest("hex");
}

export function repeated(history) {
  for (let k = 1; k <= 3; k++) {
    if (history.length < 3 * k) break;
    const last = history.slice(-k);
    if (last.every((v, i) => v === history.at(i - 2 * k) && v === history.at(i - 3 * k))) return true;
  }
  return false;
}

function disableTools(payload, api) {
  const final = { ...payload };
  delete final.parallel_tool_calls;
  delete final.parallelToolCalls;
  // Google Gemini / Vertex nests tools and toolConfig inside payload.config.
  if (api === "google-generative-ai" || api === "google-vertex"
      || ("contents" in final && final.config && typeof final.config === "object")) {
    const config = { ...final.config };
    if (Array.isArray(config.tools) && config.tools.length) {
      config.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    }
    final.config = config;
    return final;
  }
  // Bedrock Converse requires toolConfig whenever toolUse/toolResult history exists
  // and has no "none" choice; keep toolConfig and rely on prompt + tool_call terminate.
  if (api === "bedrock-converse-stream" || ("modelId" in final && "toolConfig" in final)) {
    if (final.toolConfig && typeof final.toolConfig === "object") {
      const toolConfig = { ...final.toolConfig };
      delete toolConfig.toolChoice;
      final.toolConfig = toolConfig;
    }
    return final;
  }
  // Anthropic Messages requires tools whenever tool_use/tool_result history exists.
  const isAnthropic = api === "anthropic-messages"
    || (Array.isArray(final.tools) && final.tools.some(t => t && typeof t === "object" && "input_schema" in t));
  if (isAnthropic) {
    if (Array.isArray(final.tools) && final.tools.length) final.tool_choice = { type: "none" };
    else delete final.tool_choice;
    return final;
  }
  // OpenAI Chat / Responses & Mistral: keep tools for tool-history compatibility, disable via tool_choice.
  if (Array.isArray(final.tools) && final.tools.length) {
    if ("toolChoice" in final) final.toolChoice = "none";
    else final.tool_choice = "none";
  } else {
    delete final.tool_choice;
    delete final.toolChoice;
  }
  return final;
}

export function registerGuard(pi, now = Date.now) {
  let state;
  const reset = () => {
    state = { start: now(), active: false, closing: false, turns: 0, calls: 0, tokens: 0,
      history: [], identical: new Map(), prepared: new Set(), reason: "" };
  };
  const close = reason => { state.reason ||= reason; };
  const expired = () => now() - state.start >= 180000;
  pi.on("agent_start", reset);
  pi.on("agent_end", () => { state = undefined; });
  pi.on("tool_call", e => {
    if (!state || e.parentToolCallId) return;
    if (state.closing) return { block: true, terminate: true, reason: state.reason };
    if (!dora(e.toolName) && !building(e.toolName)) return;
    if (building(e.toolName)) state.active = true;
    if (!state.active) return;
    if (expired()) close("本次 DORA 分析已达 180 秒");
    if (dora(e.toolName) && state.calls >= 24) close("已调用 24 次 DORA 工具");
    if (state.reason) return { block: true, reason: state.reason };
    if (e.toolName === evidenceTool && state.prepared.size) {
      return { block: true, reason: "场景已准备。请将 review_prepare 返回的 handle 和 plan 传给 review_execute，插件会自动取页、解码、核验并归档。不要直接调用 review.evidence。" };
    }
    if (dora(e.toolName)) state.calls++;
  });

  pi.on("turn_end", ({ message, toolResults }) => {
    if (!state || message.role !== "assistant") return;
    state.turns++;
    state.tokens += message.usage?.totalTokens ?? 0;
    const batch = message.content.filter(c => c.type === "toolCall");
    if (!batch.length) return;
    if (batch.some(c => building(c.name))) state.active = true;
    if (!state.active) return;
    const results = new Map(toolResults.map(t => [t.toolCallId, t]));
    const keys = batch.map(c => fingerprint([c.name, c.arguments]));
    state.history.push(fingerprint(keys));
    if (state.history.length > 9) state.history.shift();
    for (const [i, c] of batch.entries()) {
      if (!dora(c.name) && !building(c.name)) continue;
      // Also catch a stuck call mixed with varying side calls.
      const result = results.get(c.id);
      if (!result) continue;
      const key = fingerprint([keys[i], result.isError, result.content]);
      const count = (state.identical.get(key) ?? 0) + 1;
      state.identical.set(key, count);
      if (count >= 3) close("相同操作已返回三次相同结果");
    }
    if (repeated(state.history)) close("连续三次重复同一组工具调用");
    if (state.calls >= 24) close("已调用 24 次 DORA 工具");
    if (state.tokens >= 300000 || state.turns >= 24) close("达到本次分析的模型用量或轮次上限");
    if (expired()) close("本次 DORA 分析已达 180 秒");
  });

  pi.on("context", ({ messages }) => {
    if (!state?.active) return;
    if (expired()) close("本次 DORA 分析已达 180 秒");
    if (!state.reason) return;
    state.closing = true;
    const text = "本轮工具使用结束：" + state.reason +
      "。立即按原问题格式给出最终答复，仅使用已有证据。未完成部分说明原因，缺证据的字段填 null。不得猜测或声称已完成未执行的工作。";
    return { messages: [...messages, { role: "user", content: [{ type: "text", text }], timestamp: now() }] };
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!state?.closing || !payload || typeof payload !== "object") return;
    return disableTools(payload, ctx?.model?.api);
  });
  return {
    prepared(handle) { state?.prepared.add(handle); },
    release(handle) { state?.prepared.delete(handle); },
    missingEvidence() {
      if (state) {
        state.active = true;
        close("共享服务缺少 review.evidence，无法执行逐栋复核或生成逐栋送审清单");
      }
    },
  };
}

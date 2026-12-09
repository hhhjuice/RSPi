import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTitleUserPrompt, defaultGenerateSessionTitle, sanitizeSessionTitle } from "./auto-title.js";

const dirs: string[] = [];
const tmpDir = async () => { const d = await mkdtemp(join(tmpdir(), "rspi-autotitle-")); dirs.push(d); return d; };
const sseOf = (model: string, deltas: Record<string, unknown>[]) =>
  [...deltas.map((delta) => `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`),
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`, "data: [DONE]\n\n"].join("");

afterEach(async () => { vi.restoreAllMocks(); while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }); });

describe("auto-title helpers", () => {
  it("sanitizes titles, rejects invalid/placeholder values, and truncates by code points", () => {
    expect(sanitizeSessionTitle("<think>先分析意图</think>\n标题：「鄱阳湖洪水淹没分析。」")).toBe("鄱阳湖洪水淹没分析");
    expect(sanitizeSessionTitle('Title: "**NDVI Vegetation Change**!"')).toBe("NDVI Vegetation Change");
    expect(sanitizeSessionTitle("# 1. 提取 Sentinel-2 水体范围；\n第二行说明")).toBe("1. 提取 Sentinel-2 水体范围");
    expect(sanitizeSessionTitle("1. 提取 Sentinel-2 水体范围")).toBe("提取 Sentinel-2 水体范围");
    for (const bad of ["   ", "<think>未闭合思考", "新对话"]) expect(sanitizeSessionTitle(bad)).toBeNull();
    expect(Array.from(sanitizeSessionTitle("高分辨率遥感影像多时相耕地变化检测与面积统计分析流程优化与精度评估报告生成任务")!).length).toBeLessThanOrEqual(36);
  });

  it("builds user prompt from text, file basenames, and image flag", () => {
    const p = buildTitleUserPrompt({ userText: "帮我计算这景影像的 NDVI", files: ["inputs/sentinel2_2025.tif"] });
    expect(p).toContain("帮我计算这景影像的 NDVI"); expect(p).toContain("sentinel2_2025.tif"); expect(p).not.toContain("引用资产");
    expect(buildTitleUserPrompt({ userText: "", hasImages: true })).toContain("附带图片");
    expect(buildTitleUserPrompt({ userText: "   " })).toBeNull();
  });
});

describe("defaultGenerateSessionTitle", () => {
  it("returns null quietly when provider is missing", async () => {
    const dir = await tmpDir();
    expect(await defaultGenerateSessionTitle({ agentDir: dir, cwd: dir, model: { provider: "missing", modelId: "m" }, userText: "分析洪水范围" })).toBeNull();
  });

  it("omits temperature and tiny max_tokens for reasoning models", async () => {
    const dir = await tmpDir();
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://127.0.0.1:9999/v1", api: "openai-completions", apiKey: "not-needed", models: [{ id: "qwen3-vl", name: "Qwen3 VL", reasoning: true, input: ["text", "image"] }] } } }));
    let body: Record<string, unknown> | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      return new Response(sseOf("qwen3-vl", [{ role: "assistant", reasoning_content: "想识别船体型号" }, { content: "「遥感影像船体型号识别。」" }]), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    expect(await defaultGenerateSessionTitle({ agentDir: dir, cwd: dir, model: { provider: "local", modelId: "qwen3-vl" }, userText: '"inputs/011.jpg"识别一下影像中船体的型号。' })).toBe("遥感影像船体型号识别");
    expect(body?.temperature).toBeUndefined();
    expect(Number(body?.max_completion_tokens ?? body?.max_tokens ?? 0)).toBeGreaterThanOrEqual(1024);
  });

  it("prefers roles.title and falls back to session model when unavailable", async () => {
    const dir = await tmpDir();
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://127.0.0.1:9999/v1", api: "openai-completions", apiKey: "not-needed", models: [{ id: "main-model", name: "Main", reasoning: false, input: ["text"] }, { id: "fast-title", name: "Fast", reasoning: false, input: ["text"] }] } } }));
    await writeFile(join(dir, "rspi.json"), JSON.stringify({ roles: { title: "local/fast-title" } }));
    const models: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      if (typeof init?.body === "string") { const m = (JSON.parse(init.body) as { model?: string }).model; if (m) models.push(m); }
      return new Response(sseOf("fast-title", [{ content: "洪水淹没范围评估" }]), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });
    expect(await defaultGenerateSessionTitle({ agentDir: dir, cwd: dir, model: { provider: "local", modelId: "main-model" }, userText: "评估鄱阳湖洪水面积" })).toBe("洪水淹没范围评估");
    await writeFile(join(dir, "rspi.json"), JSON.stringify({ roles: { title: "local/missing-model" } }));
    expect(await defaultGenerateSessionTitle({ agentDir: dir, cwd: dir, model: { provider: "local", modelId: "main-model" }, userText: "评估鄱阳湖洪水面积" })).toBe("洪水淹没范围评估");
    expect(models).toEqual(["fast-title", "main-model"]);
  });
});

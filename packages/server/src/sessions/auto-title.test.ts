import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTitleUserPrompt, defaultGenerateSessionTitle, sanitizeSessionTitle } from "./auto-title.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("sanitizeSessionTitle", () => {
  it("strips think blocks, quotes, prefixes, markdown, and trailing punctuation", () => {
    expect(sanitizeSessionTitle("<think>先分析意图</think>\n标题：「鄱阳湖洪水淹没分析。」")).toBe(
      "鄱阳湖洪水淹没分析",
    );
    expect(sanitizeSessionTitle('Title: "**NDVI Vegetation Change**!"')).toBe("NDVI Vegetation Change");
    expect(sanitizeSessionTitle("# 1. 提取 Sentinel-2 水体范围；\n第二行说明")).toBe("1. 提取 Sentinel-2 水体范围");
    expect(sanitizeSessionTitle("1. 提取 Sentinel-2 水体范围")).toBe("提取 Sentinel-2 水体范围");
  });

  it("rejects empty strings, unclosed think blocks, and default placeholder", () => {
    expect(sanitizeSessionTitle("   ")).toBeNull();
    expect(sanitizeSessionTitle("<think>未闭合思考")).toBeNull();
    expect(sanitizeSessionTitle("新对话")).toBeNull();
  });

  it("truncates overly long titles cleanly by code points", () => {
    const longTitle = "高分辨率遥感影像多时相耕地变化检测与面积统计分析流程优化与精度评估报告生成任务";
    const result = sanitizeSessionTitle(longTitle);
    expect(result).not.toBeNull();
    expect(Array.from(result!).length).toBeLessThanOrEqual(36);
  });
});

describe("buildTitleUserPrompt", () => {
  it("combines text, file basenames, and asset attachments", () => {
    const prompt = buildTitleUserPrompt({
      userText: "帮我计算这景影像的 NDVI",
      files: ["inputs/sentinel2_2025.tif"],
      attachments: ["asset-1"],
    });
    expect(prompt).toContain("帮我计算这景影像的 NDVI");
    expect(prompt).toContain("sentinel2_2025.tif");
    expect(prompt).toContain("asset-1");
  });

  it("handles image-only and empty inputs", () => {
    expect(buildTitleUserPrompt({ userText: "", hasImages: true })).toContain("附带图片");
    expect(buildTitleUserPrompt({ userText: "   " })).toBeNull();
  });
});

describe("defaultGenerateSessionTitle", () => {
  it("returns null quietly when no configured provider or model exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rspi-autotitle-"));
    dirs.push(dir);
    const title = await defaultGenerateSessionTitle({
      agentDir: dir,
      cwd: dir,
      model: { provider: "missing-provider", modelId: "missing-model" },
      userText: "分析洪水范围",
    });
    expect(title).toBeNull();
  });

  it("omits temperature and tiny max_tokens so reasoning models return clean titles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rspi-autotitle-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:9999/v1",
            api: "openai-completions",
            apiKey: "not-needed",
            models: [{ id: "qwen3-vl", name: "Qwen3 VL", reasoning: true, input: ["text", "image"] }],
          },
        },
      }),
    );

    let capturedBody: Record<string, unknown> | undefined;
    const sse = [
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"qwen3-vl","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"用户想识别船体型号"},"finish_reason":null}]}\n\n',
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"qwen3-vl","choices":[{"index":0,"delta":{"content":"「遥感影像船体型号识别。」"},"finish_reason":null}]}\n\n',
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"qwen3-vl","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (typeof init?.body === "string") capturedBody = JSON.parse(init.body) as Record<string, unknown>;
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });

    const title = await defaultGenerateSessionTitle({
      agentDir: dir,
      cwd: dir,
      model: { provider: "local", modelId: "qwen3-vl" },
      userText: '"inputs/011.jpg"识别一下影像中船体的型号。',
    });

    expect(title).toBe("遥感影像船体型号识别");
    expect(capturedBody?.temperature).toBeUndefined();
    const sentMax = Number(capturedBody?.max_completion_tokens ?? capturedBody?.max_tokens ?? 0);
    expect(sentMax).toBeGreaterThanOrEqual(1024);
  });

  it("prefers roles.title over the session model and falls back when roles.title is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rspi-autotitle-role-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:9999/v1",
            api: "openai-completions",
            apiKey: "not-needed",
            models: [
              { id: "main-model", name: "Main", reasoning: false, input: ["text"] },
              { id: "fast-title", name: "Fast Title", reasoning: false, input: ["text"] },
            ],
          },
        },
      }),
    );
    await writeFile(join(dir, "rspi.json"), JSON.stringify({ roles: { title: "local/fast-title" } }));

    const requestedModels: string[] = [];
    const sse = [
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"fast-title","choices":[{"index":0,"delta":{"content":"洪水淹没范围评估"},"finish_reason":null}]}\n\n',
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"fast-title","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { model?: string };
        if (parsed.model) requestedModels.push(parsed.model);
      }
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });

    const preferred = await defaultGenerateSessionTitle({
      agentDir: dir,
      cwd: dir,
      model: { provider: "local", modelId: "main-model" },
      userText: "帮我评估一下鄱阳湖区域洪水淹没面积",
    });
    expect(preferred).toBe("洪水淹没范围评估");
    expect(requestedModels).toEqual(["fast-title"]);

    // Unavailable roles.title falls back to active session model
    await writeFile(join(dir, "rspi.json"), JSON.stringify({ roles: { title: "local/missing-model" } }));
    const fallback = await defaultGenerateSessionTitle({
      agentDir: dir,
      cwd: dir,
      model: { provider: "local", modelId: "main-model" },
      userText: "帮我评估一下鄱阳湖区域洪水淹没面积",
    });
    expect(fallback).toBe("洪水淹没范围评估");
    expect(requestedModels).toEqual(["fast-title", "main-model"]);
  });
});

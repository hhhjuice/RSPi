import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";

const mockCompact = vi.hoisted(() => vi.fn());

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, compact: mockCompact };
});

import context from "./index.js";

afterEach(() => {
  mockCompact.mockReset();
  vi.unstubAllEnvs();
});

test("batches image eviction and retains text, view mapping and persisted history", async () => {
  const h = extensionHarness(context, "/tmp");
  const messages = Array.from({ length: 7 }, (_, i) => ({
    role: "toolResult",
    details: { viewId: "v" + i },
    content: [
      { type: "text", text: "原始说明" },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ],
  }));
  expect(await h.emit("context", { messages: messages.slice(0, 6) })).toBeUndefined();
  const result = (await h.emit("context", { messages })) as { messages: typeof messages };
  expect(result.messages.filter((m) => m.content.some((c) => c.type === "image"))).toHaveLength(3);
  expect(result.messages[0].content[1]).toMatchObject({ type: "text", text: expect.stringContaining("v0") });
  expect(result.messages[0].content[0]).toEqual(messages[0].content[0]);
  expect(messages[0].content[1].type).toBe("image");
});

test("routes session_before_compact to roles.compaction when configured and falls back cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "rspi-context-compact-"));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  try {
    const h = extensionHarness(context, root);
    const fakeModel = { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 Mini" };
    const getApiKeyAndHeaders = vi.fn(async () => ({
      ok: true as const,
      apiKey: "sk-test",
      headers: { "x-test": "1" },
    }));
    (h.ctx as unknown as { modelRegistry: unknown }).modelRegistry = {
      find: vi.fn((provider: string, id: string) =>
        provider === "openai" && id === "gpt-4.1-mini" ? fakeModel : undefined,
      ),
      getAvailable: vi.fn(() => [fakeModel]),
      getApiKeyAndHeaders,
    };

    const controller = new AbortController();
    const event = {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 },
      branchEntries: [],
      customInstructions: "保留空间参考信息",
      reason: "manual",
      willRetry: false,
      signal: controller.signal,
    };

    // Unconfigured: falls back to Pi default compaction
    expect(await h.emit("session_before_compact", event)).toBeUndefined();
    expect(mockCompact).not.toHaveBeenCalled();

    // Configured: calls compact with configured model
    writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ roles: { compaction: "openai/gpt-4.1-mini" } }));
    const expectedCompaction = { summary: "已压缩摘要", firstKeptEntryId: "e1", tokensBefore: 1000 };
    mockCompact.mockResolvedValueOnce(expectedCompaction);
    expect(await h.emit("session_before_compact", event)).toEqual({ compaction: expectedCompaction });
    expect(mockCompact).toHaveBeenCalledWith(
      event.preparation,
      fakeModel,
      "sk-test",
      { "x-test": "1" },
      "保留空间参考信息",
      controller.signal,
      undefined,
      undefined,
      undefined,
    );

    // Auth error: falls back cleanly without throwing
    getApiKeyAndHeaders.mockResolvedValueOnce({ ok: false as const, error: "missing key" } as never);
    expect(await h.emit("session_before_compact", event)).toBeUndefined();

    // Runtime error (not aborted): falls back cleanly
    mockCompact.mockRejectedValueOnce(new Error("upstream 500"));
    expect(await h.emit("session_before_compact", event)).toBeUndefined();

    // Aborted signal: rethrows
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    mockCompact.mockRejectedValueOnce(new Error("cancelled"));
    await expect(
      h.emit("session_before_compact", { ...event, signal: aborted.signal }),
    ).rejects.toThrow("cancelled");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

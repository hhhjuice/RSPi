import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";

const mockCompact = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-coding-agent", async (orig) => ({ ...(await orig<typeof import("@earendil-works/pi-coding-agent")>()), compact: mockCompact }));
import context from "./index.js";

const tmp = makeTempDirs();
afterEach(() => { mockCompact.mockReset(); vi.unstubAllEnvs(); tmp.clean(); });

test("batches image eviction by total image blocks across single and multi-image messages without mutating input", async () => {
  const h = extensionHarness(context, "/tmp");
  const img = () => ({ type: "image", data: "AA==", mimeType: "image/png" });
  const msgs = Array.from({ length: 7 }, (_, i) => ({ role: "toolResult", details: { viewId: "v" + i }, content: [{ type: "text", text: "说明" }, img()] }));
  expect(await h.emit("context", { messages: msgs.slice(0, 6) })).toBeUndefined();
  const res = (await h.emit("context", { messages: msgs })) as { messages: typeof msgs };
  expect(res.messages.filter((m) => m.content.some((c) => c.type === "image"))).toHaveLength(3);
  expect(res.messages[0].content[1]).toMatchObject({ type: "text", text: expect.stringContaining("v0") });
  expect(msgs[0].content[1].type).toBe("image");

  // Single message containing 8 images must also trigger eviction down to keep=3 image blocks
  const multi = [{ role: "user", content: Array.from({ length: 8 }, img) }];
  const evicted = (await h.emit("context", { messages: multi })) as { messages: typeof multi };
  expect(evicted.messages[0].content.filter((c) => c.type === "image")).toHaveLength(3);
});

test("routes session_before_compact to roles.compaction, falls back on auth/runtime errors, and rethrows aborts", async () => {
  const root = tmp.create("rspi-ctx-"), agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true }); vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const h = extensionHarness(context, root);
  const fakeModel = { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 Mini" };
  const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const, apiKey: "sk-test", headers: { "x-test": "1" } }));
  (h.ctx as unknown as { modelRegistry: unknown }).modelRegistry = {
    find: vi.fn((p: string, id: string) => (p === "openai" && id === "gpt-4.1-mini" ? fakeModel : undefined)),
    getAvailable: vi.fn(() => [fakeModel]), getApiKeyAndHeaders,
  };
  const controller = new AbortController();
  const ev = { type: "session_before_compact", preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 }, branchEntries: [], customInstructions: "保留CRS", reason: "manual", willRetry: false, signal: controller.signal };

  expect(await h.emit("session_before_compact", ev)).toBeUndefined();
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ roles: { compaction: "openai/gpt-4.1-mini" } }));
  const expected = { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 1000 };
  mockCompact.mockResolvedValueOnce(expected);
  expect(await h.emit("session_before_compact", ev)).toEqual({ compaction: expected });
  expect(mockCompact).toHaveBeenCalledWith(ev.preparation, fakeModel, "sk-test", { "x-test": "1" }, "保留CRS", controller.signal, undefined, undefined, undefined);

  getApiKeyAndHeaders.mockResolvedValueOnce({ ok: false as const, error: "missing" } as never);
  expect(await h.emit("session_before_compact", ev)).toBeUndefined();
  mockCompact.mockRejectedValueOnce(new Error("upstream 500"));
  expect(await h.emit("session_before_compact", ev)).toBeUndefined();

  const aborted = new AbortController(); aborted.abort(new Error("cancelled"));
  mockCompact.mockRejectedValueOnce(new Error("cancelled"));
  await expect(h.emit("session_before_compact", { ...ev, signal: aborted.signal })).rejects.toThrow("cancelled");
});

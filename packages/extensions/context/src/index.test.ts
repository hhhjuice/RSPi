import { expect, test } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import context from "./index.js";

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

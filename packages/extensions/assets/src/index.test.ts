import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAsset, upsertAsset } from "@rspi/core";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import assets from "./index.js";

let cwd: string;
let agent: string;
let requests: string[];
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-asset-"));
  agent = join(cwd, "agent");
  await mkdir(agent);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  requests = [];
  await writeFile(
    join(agent, "rspi.json"),
    JSON.stringify({
      transfer: {
        servers: {
          example: {
            adapter: "http",
            upload: { url: "http://fixture.invalid/upload/{filename}", receipt: { handle: "$.handle" } },
            download: { urlPattern: "^http://fixture.invalid/products/" },
          },
        },
      },
    }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL | string, init: RequestInit) => {
      requests.push(String(url));
      if (init.method === "POST") {
        for await (const _chunk of init.body as unknown as AsyncIterable<Buffer>) {
          /* consume upload */
        }
        return Response.json({ handle: "opaque:server-handle" });
      }
      return new Response("artifact");
    }),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

it("递归改写输入，跳过输出参数，复用句柄并向 Pi 发布资产条目", async () => {
  const h = extensionHarness(assets, cwd);
  await writeFile(join(cwd, "scene.tif"), "abc");
  const input = {
    sources: [{ file: "scene.tif" }, "scene.tif"],
    destPath: "scene.tif",
    output_file: "scene.tif",
  };
  expect(await h.emit("tool_call", { toolName: "mcp__example__compute", input })).toBeUndefined();
  expect(input).toEqual({
    sources: [{ file: "opaque:server-handle" }, "opaque:server-handle"],
    destPath: "scene.tif",
    output_file: "scene.tif",
  });
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-asset", data: { assetId: "a1" } });
  expect(await h.emit("tool_call", { toolName: "mcp__example__compute", input })).toBeUndefined();
  expect(requests).toHaveLength(1);
  expect((await h.run("asset_info", { asset: "a1" })).details).toMatchObject({
    remoteRefs: { example: { handle: "opaque:server-handle" } },
  });
  expect((await h.run("asset_stage", { server: "example", assets: ["a1"] })).details).toEqual({
    server: "example",
    assets: [{ assetId: "a1", handle: "opaque:server-handle" }],
  });
});

it("阻止 display_only 的 ID、路径和远程句柄进入定量工具，拦截发生在上传之前", async () => {
  const h = extensionHarness(assets, cwd);
  await writeFile(join(cwd, "view.png"), "display");
  await writeFile(join(cwd, "scene.tif"), "other");
  const a = upsertAsset(cwd, {
    kind: "image",
    localPath: "view.png",
    dataRole: "display_only",
    remoteRefs: { example: { server: "example", handle: "handle:image", status: "ready" } },
  });
  for (const value of [a.assetId, "view.png", join(cwd, "view.png"), "handle:image"]) {
    expect(
      await h.emit("tool_call", { toolName: "mcp__example__stats", input: { inputs: ["scene.tif", value] } }),
    ).toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
  }
  expect(requests).toEqual([]);
});

it("传输跳过的字段仍检查已登记的展示资产", async () => {
  const h = extensionHarness(assets, cwd);
  const path = join(agent, "rspi.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.transfer.servers.example.skipFields = ["references"];
  await writeFile(path, JSON.stringify(config));
  await writeFile(join(cwd, "view.png"), "display");
  const asset = upsertAsset(cwd, {
    kind: "image", localPath: "view.png", dataRole: "display_only",
    remoteRefs: { example: { server: "example", handle: "remote:view", status: "ready" } },
  });
  for (const value of [asset.assetId, "./view.png", "remote:view"]) {
    const input = { references: [{ image: value }] };
    const call = { toolName: "mcp__example__stats", input };
    await expect(h.emit("tool_call", call)).resolves.toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
    await expect(h.emit("tool_call", { ...call, toolName: "mcp__example__preview" })).resolves.toBeUndefined();
    expect(input.references[0].image).toBe(value);
  }
  expect(requests).toEqual([]);
});

it("下载 RPC 结构化产物，保留原结果与来源，并仅把所属任务资产注入系统上下文", async () => {
  const h = extensionHarness(assets, cwd);
  const extra = upsertAsset(cwd, { kind: "other", notes: "unrelated" });
  const structuredContent = {
    content: [
      { type: "resource_link", uri: "http://fixture.invalid/products/result.tif", handle: "remote:id" },
    ],
  };
  const patched = await h.emit("tool_result", {
    toolName: "mcp__example__stats",
    toolCallId: "c1",
    isError: false,
    input: {},
    content: [],
    structuredContent,
  });
  expect(patched).toMatchObject({
    content: [{ text: expect.stringContaining("result.tif") }],
    structuredContent,
  });
  const asset = getAsset(cwd, "a2")!;
  expect(await readFile(join(cwd, asset.localPath!), "utf8")).toBe("artifact");
  expect(asset.producedBy?.toolCallId).toBe("c1");
  expect(asset.remoteRefs?.example?.handle).toBe("remote:id");
  const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", prompt);
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain(asset.assetId);
  expect(prompt.systemPromptOptions.sections.rspi_assets).not.toContain(extra.assetId);
  expect(
    (await h.run("asset_annotate", { asset: asset.assetId, notes: "measured", dataRole: "quantitative" }))
      .details,
  ).toMatchObject({ notes: "measured", dataRole: "quantitative" });
  expect((await h.run("asset_list", { q: "measured" })).details).toHaveLength(1);
});

it("失败产物对模型可见且不阻断同次调用的其他下载", async () => {
  const h = extensionHarness(assets, cwd);
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("good"));
  const content = ["broken.tif", "good.tif"].map((name) => ({
    type: "text",
    text: "http://fixture.invalid/products/" + name,
  }));
  const result = await h.emit("tool_result", {
    toolName: "mcp__example__stats",
    toolCallId: "c2",
    input: {},
    content,
  });
  expect(result).toMatchObject({
    isError: true,
    content: [
      ...content,
      { text: expect.stringContaining("503") },
      { text: expect.stringContaining("good.tif") },
    ],
  });
  expect(getAsset(cwd, "a1")?.localPath).toMatch(/good\.tif$/);
});

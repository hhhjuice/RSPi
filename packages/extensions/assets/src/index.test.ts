import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { upsertAsset } from "@rspi/core";
import { savePlan } from "@rspi/core/tasks";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import assets from "./index.js";

let cwd: string;
let agent: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-asset-"));
  agent = join(cwd, "agent");
  await mkdir(agent);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

it("仅注册内部资产查询与标注工具", async () => {
  const h = extensionHarness(assets, cwd);
  expect(new Set(h.tools.keys())).toEqual(new Set(["asset_list", "asset_info", "asset_annotate"]));

  await writeFile(join(cwd, "scene.tif"), "abc");
  const registered = upsertAsset(cwd, {
    kind: "raster",
    localPath: "scene.tif",
    spectral: { bandCount: 2, dtype: "uint16" },
  });

  expect((await h.run("asset_info", { asset: registered.assetId })).details).toMatchObject({
    assetId: registered.assetId,
    localPath: "scene.tif",
  });

  const annotated = await h.run("asset_annotate", {
    asset: registered.assetId,
    dataRole: "quantitative",
    bandSemantics: ["red", "nir"],
    notes: "calibrated reflectance",
  });
  expect(annotated.details).toMatchObject({
    assetId: registered.assetId,
    dataRole: "quantitative",
    notes: "calibrated reflectance",
    spectral: { bandCount: 2, dtype: "uint16", bandSemantics: ["red", "nir"] },
  });
  expect(h.entries.at(-1)).toMatchObject({
    customType: "rspi-asset",
    data: { assetId: registered.assetId, notes: "calibrated reflectance" },
  });
  expect((await h.run("asset_list", { q: "calibrated" })).details).toHaveLength(1);
  expect((await h.run("asset_list", { kind: "vector" })).details).toHaveLength(0);

  await writeFile(join(cwd, "preview.png"), "png");
  const view = upsertAsset(cwd, {
    kind: "image",
    localPath: "preview.png",
    dataRole: "display_only",
    producedBy: { tool: "geo_view", toolCallId: "v1" },
  });
  await expect(
    h.run("asset_annotate", { asset: view.assetId, dataRole: "quantitative" }),
  ).rejects.toThrow(/display_only/);
});

it("仅把当前任务与计划关联的资产摘要注入 rspi_assets", async () => {
  const h = extensionHarness(assets, cwd);
  await writeFile(join(cwd, "input.tif"), "in");
  await writeFile(join(cwd, "out.tif"), "out");
  await writeFile(join(cwd, "other.tif"), "other");
  const inputAsset = upsertAsset(cwd, {
    kind: "raster",
    localPath: "input.tif",
    dataRole: "quantitative",
    spatial: { frame: "projected", crs: "EPSG:32650", width: 100, height: 80 },
    spectral: { bandCount: 4, dtype: "uint16" },
  });
  const unrelated = upsertAsset(cwd, { kind: "other", localPath: "other.tif", notes: "unrelated" });

  savePlan(h.writer, h.ctx, {
    taskId: "t-1",
    goal: "指数计算",
    status: "approved",
    inputs: [inputAsset.assetId],
    revisions: [],
    steps: [{ id: "s1", title: "计算", executor: "main", dependsOn: [], status: "pending" }],
  });
  const taskAsset = upsertAsset(cwd, {
    taskId: "t-1",
    kind: "raster",
    localPath: "out.tif",
    dataRole: "quantitative",
  });

  const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", prompt);
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain(inputAsset.assetId);
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain("EPSG:32650");
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain("4b uint16");
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain("100x80");
  expect(prompt.systemPromptOptions.sections.rspi_assets).toContain(taskAsset.assetId);
  expect(prompt.systemPromptOptions.sections.rspi_assets).not.toContain(unrelated.assetId);
});

it("阻止 display_only 与 geo_view 产物进入定量工具，放行查看类工具与输出字段", async () => {
  const h = extensionHarness(assets, cwd);
  await writeFile(join(cwd, "view.png"), "display");
  await writeFile(join(cwd, "rendered.png"), "view");
  await writeFile(join(cwd, "scene.tif"), "quant");

  const displayAsset = upsertAsset(cwd, {
    kind: "image",
    localPath: "view.png",
    dataRole: "display_only",
  });
  const geoViewAsset = upsertAsset(cwd, {
    kind: "image",
    localPath: "rendered.png",
    producedBy: { tool: "geo_view", toolCallId: "v2" },
  });
  const quantAsset = upsertAsset(cwd, {
    kind: "raster",
    localPath: "scene.tif",
    dataRole: "quantitative",
  });

  for (const value of [displayAsset.assetId, "view.png", "./view.png", join(cwd, "view.png"), geoViewAsset.assetId]) {
    expect(
      await h.emit("tool_call", { toolName: "geo_index", input: { asset: value } }),
    ).toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
    expect(
      await h.emit("tool_call", { toolName: "geo_band_stats", input: { asset: value } }),
    ).toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
    expect(
      await h.emit("tool_call", { toolName: "mcp__example__stats", input: { inputs: ["scene.tif", { file: value }] } }),
    ).toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
  }

  // 查看类 MCP 工具允许读取 display_only 视图
  expect(
    await h.emit("tool_call", { toolName: "mcp__example__preview", input: { image: displayAsset.assetId } }),
  ).toBeUndefined();

  // 输出类字段（output* / out_* / dest*）跳过守卫
  expect(
    await h.emit("tool_call", {
      toolName: "mcp__example__stats",
      input: {
        source: quantAsset.assetId,
        outputPath: "view.png",
        out_file: displayAsset.assetId,
        dest: { preview: join(cwd, "view.png") },
      },
    }),
  ).toBeUndefined();

  // 定量资产可正常进入定量工具
  expect(
    await h.emit("tool_call", { toolName: "geo_index", input: { asset: quantAsset.assetId } }),
  ).toBeUndefined();
});

it("允许非查看类 MCP 工具传入工作区与 dataRoots 之外的既有本地路径，仍拦截账本内 display_only 资产", async () => {
  const h = extensionHarness(assets, cwd);
  const externalDir = await mkdtemp(join(tmpdir(), "rspi-asset-external-"));
  try {
    const externalFile = join(externalDir, "outside.tif");
    await writeFile(externalFile, "external");
    await writeFile(join(cwd, "view.png"), "display");
    const displayAsset = upsertAsset(cwd, {
      kind: "image",
      localPath: "view.png",
      dataRole: "display_only",
    });

    expect(
      await h.emit("tool_call", {
        toolName: "mcp__example__compute",
        input: { path: externalFile },
      }),
    ).toBeUndefined();

    expect(
      await h.emit("tool_call", {
        toolName: "mcp__example__compute",
        input: { path: externalFile, overlay: join(cwd, "view.png") },
      }),
    ).toMatchObject({ block: true, reason: expect.stringContaining(displayAsset.assetId) });
  } finally {
    await rm(externalDir, { recursive: true, force: true });
  }
});

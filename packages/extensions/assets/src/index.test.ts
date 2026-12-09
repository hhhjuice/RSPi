import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { upsertAsset } from "@rspi/core";
import { savePlan } from "@rspi/core/tasks";
import { extensionHarness, makeTempDirs } from "../../../cli/src/__fixtures__/extension-harness.js";
import assets from "./index.js";

const tmp = makeTempDirs();
let cwd: string;
beforeEach(async () => { cwd = tmp.create("rspi-asset-"); const a = join(cwd, "agent"); await mkdir(a); vi.stubEnv("PI_CODING_AGENT_DIR", a); });
afterEach(() => { vi.unstubAllEnvs(); tmp.clean(); });

it("registers asset tools, annotates metadata, guards geo_view role, and injects task/plan assets into rspi_assets", async () => {
  const h = extensionHarness(assets, cwd);
  expect(new Set(h.tools.keys())).toEqual(new Set(["asset_list", "asset_info", "asset_annotate"]));
  for (const [f, c] of [["scene.tif", "abc"], ["preview.png", "png"], ["out.tif", "out"], ["other.tif", "other"]]) await writeFile(join(cwd, f), c);

  const reg = upsertAsset(cwd, { kind: "raster", localPath: "scene.tif", spatial: { frame: "projected", crs: "EPSG:32650", width: 100, height: 80 }, spectral: { bandCount: 2, dtype: "uint16" } });
  expect((await h.run("asset_info", { asset: reg.assetId })).details).toMatchObject({ assetId: reg.assetId, localPath: "scene.tif" });
  expect((await h.run("asset_annotate", { asset: reg.assetId, dataRole: "quantitative", bandSemantics: ["red", "nir"], notes: "calibrated" })).details)
    .toMatchObject({ assetId: reg.assetId, dataRole: "quantitative", notes: "calibrated", spectral: { bandCount: 2, bandSemantics: ["red", "nir"] } });
  expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-asset", data: { assetId: reg.assetId } });
  expect((await h.run("asset_list", { q: "calibrated" })).details).toHaveLength(1);
  expect((await h.run("asset_list", { kind: "vector" })).details).toHaveLength(0);

  const view = upsertAsset(cwd, { kind: "image", localPath: "preview.png", dataRole: "display_only", producedBy: { tool: "geo_view", toolCallId: "v1" } });
  await expect(h.run("asset_annotate", { asset: view.assetId, dataRole: "quantitative" })).rejects.toThrow(/display_only/);

  const unrelated = upsertAsset(cwd, { kind: "other", localPath: "other.tif" });
  savePlan(h.writer, h.ctx, { taskId: "t-1", goal: "指数计算", status: "approved", inputs: [reg.assetId], revisions: [], steps: [{ id: "s1", title: "计算", executor: "main", dependsOn: [], status: "pending" }] });
  const taskAsset = upsertAsset(cwd, { taskId: "t-1", kind: "raster", localPath: "out.tif", dataRole: "quantitative" });
  const prompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await h.emit("before_agent_start", prompt);
  for (const s of [reg.assetId, "EPSG:32650", "2b uint16", "100x80", taskAsset.assetId]) expect(prompt.systemPromptOptions.sections.rspi_assets).toContain(s);
  expect(prompt.systemPromptOptions.sections.rspi_assets).not.toContain(unrelated.assetId);
});

it("blocks display_only/geo_view in quantitative tools while allowing viewing tools, output fields, and external paths", async () => {
  const h = extensionHarness(assets, cwd), extDir = tmp.create("rspi-asset-ext-");
  for (const [p, c] of [[join(cwd, "view.png"), "d"], [join(cwd, "rendered.png"), "v"], [join(cwd, "scene.tif"), "q"], [join(extDir, "outside.tif"), "e"]]) await writeFile(p, c);
  const disp = upsertAsset(cwd, { kind: "image", localPath: "view.png", dataRole: "display_only" });
  const gv = upsertAsset(cwd, { kind: "image", localPath: "rendered.png", producedBy: { tool: "geo_view", toolCallId: "v2" } });
  const quant = upsertAsset(cwd, { kind: "raster", localPath: "scene.tif", dataRole: "quantitative" });

  for (const val of [disp.assetId, "view.png", "./view.png", join(cwd, "view.png"), gv.assetId]) {
    for (const [toolName, input] of [["geo_index", { asset: val }], ["geo_band_stats", { asset: val }], ["mcp__ex__stats", { inputs: ["scene.tif", { file: val }] }]] as const)
      expect(await h.emit("tool_call", { toolName, input })).toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
  }
  expect(await h.emit("tool_call", { toolName: "mcp__ex__preview", input: { image: disp.assetId } })).toBeUndefined();
  expect(await h.emit("tool_call", { toolName: "mcp__ex__stats", input: { source: quant.assetId, outputPath: "view.png", out_file: disp.assetId, dest: { p: join(cwd, "view.png") } } })).toBeUndefined();
  expect(await h.emit("tool_call", { toolName: "geo_index", input: { asset: quant.assetId } })).toBeUndefined();
  expect(await h.emit("tool_call", { toolName: "mcp__ex__compute", input: { path: join(extDir, "outside.tif") } })).toBeUndefined();
  expect(await h.emit("tool_call", { toolName: "mcp__ex__compute", input: { path: join(extDir, "outside.tif"), overlay: join(cwd, "view.png") } })).toMatchObject({ block: true, reason: expect.stringContaining(disp.assetId) });
});

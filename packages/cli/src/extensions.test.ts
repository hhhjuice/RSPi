import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { STATIC_TOOL_CATALOG, upsertAsset } from "@rspi/core";
import { writeProjectFile } from "@rspi/core/paths";
import { savePlan } from "@rspi/core/tasks";
import { afterEach, expect, test, vi } from "vitest";
import { extensionHarness, makeTempDirs } from "./__fixtures__/extension-harness.js";
import { buildExtensions } from "./extensions.js";

const tmp = makeTempDirs();
const origArgv1 = process.argv[1];
afterEach(() => { process.argv[1] = origArgv1; vi.unstubAllEnvs(); tmp.clean(); });

test("assembles 9 extensions in strict order, validates cross-provider JSON Schemas, and aligns STATIC_TOOL_CATALOG", () => {
  const factories = buildExtensions();
  expect(factories.map((i) => i.name)).toEqual(["permission", "assets", "geo", "plan", "subagent", "memory", "report", "context", "prompt"]);
  expect(factories.every((i) => typeof i.factory === "function")).toBe(true);

  const h = extensionHarness(factories.map((i) => i.factory), tmp.create("rspi-schema-"));
  const issues: string[] = [];
  function visit(node: unknown, path: string) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return void node.forEach((x, i) => visit(x, `${path}[${i}]`));
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.items)) issues.push(`${path}.items must not be tuple`);
    if (Array.isArray(o.enum) && typeof o.type !== "string") issues.push(`${path}.enum untyped`);
    if (o.const !== undefined && typeof o.type !== "string") issues.push(`${path}.const untyped`);
    if (Array.isArray(o.anyOf)) {
      if (!o.anyOf.length) issues.push(`${path}.anyOf empty`);
      o.anyOf.forEach((b, i) => { if (!b || typeof b !== "object" || typeof (b as Record<string, unknown>).type !== "string") issues.push(`${path}.anyOf[${i}] untyped`); });
    }
    for (const [k, v] of Object.entries(o)) visit(v, `${path}.${k}`);
  }
  for (const [name, params] of h.toolSchemas) { expect((params as { type?: unknown })?.type, name).toBe("object"); visit(params, name); }
  expect(h.toolSchemas.size).toBe(19);
  expect(issues).toEqual([]);
  const catalogIds = new Set(STATIC_TOOL_CATALOG.map((i) => i.id));
  expect([...h.toolSchemas.keys()].filter((n) => !catalogIds.has(n))).toEqual([]);
  expect(STATIC_TOOL_CATALOG.filter((i) => i.group === "geo" || i.group === "workflow").map((i) => i.id).filter((id) => !h.toolSchemas.has(id))).toEqual([]);
});

test("loads all 9 extensions together without collisions and enforces planning > yolo & display_only guards", async () => {
  const cwd = tmp.create("rspi-all-ext-"), agentDir = join(cwd, "agent");
  await mkdir(agentDir, { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  process.argv[1] = join(fileURLToPath(new URL("../../../resources/", import.meta.url)), "bin.js");
  await writeFile(join(cwd, "scene.tif"), "pixels");
  await writeFile(join(cwd, "view.png"), "preview");
  const asset = upsertAsset(cwd, { kind: "raster", localPath: "scene.tif", dataRole: "quantitative", spatial: { frame: "pixel", crs: null } });
  const display = upsertAsset(cwd, { kind: "image", localPath: "view.png", dataRole: "display_only", producedBy: { tool: "geo_view", toolCallId: "v1" } });
  writeProjectFile(cwd, ".pi/rspi/memory/project.md", "# 区域概况\n测试记忆。\n");

  const h = extensionHarness(buildExtensions().map((i) => i.factory), cwd);
  savePlan(h.writer, h.ctx, { taskId: "t-all", goal: "联合测试", status: "approved", inputs: [asset.assetId], revisions: [], steps: [{ id: "s1", title: "步骤一", executor: "main", dependsOn: [], status: "pending" }] });

  const opts: { customPrompt?: string; sections: Record<string, string> } = { sections: {} };
  await h.emit("before_agent_start", { systemPromptOptions: opts });
  expect(opts.customPrompt).toContain("RSPi");
  for (const forbidden of ["plan_create", "report_write", "dispatch"]) expect(opts.customPrompt).not.toContain(forbidden);
  expect(Object.keys(opts.sections)).toEqual(expect.arrayContaining(["rspi_assets", "rspi_task", "rspi_subagents", "rspi_memory", "rspi_env"]));
  expect(h.tools.size).toBe(19);
  expect(new Set(h.commands.keys())).toEqual(new Set(["yolo", "plan", "memory"]));

  // Hook ordering: planning read-only > yolo, plan approval clears read-only, display_only still blocks quantitative tools
  const h2 = extensionHarness(buildExtensions().filter(({ name }) => ["permission", "assets", "plan"].includes(name)).map((i) => i.factory), cwd);
  h2.annotations.set("mcp__lab__inspect", { readOnlyHint: true });
  h2.annotations.set("mcp__lab__preview", { readOnlyHint: true });
  h2.annotations.set("mcp__lab__delete", { readOnlyHint: true, destructiveHint: true });
  const call = (toolName: string, input: object) => h2.emit("tool_call", { toolName, input, toolCallId: "c" });

  await h2.command("yolo"); await h2.command("plan");
  for (const [t, inp] of [["geo_vector_io", { write: false }], ["tool_search", {}], ["mcp__lab__inspect", { image: asset.assetId }]] as const)
    await expect(call(t, inp)).resolves.toBeUndefined();
  for (const [t, inp] of [["geo_vector_io", { write: true }], ["asset_annotate", { asset: asset.assetId }], ["mcp__lab__compute", { image: asset.assetId }], ["mcp__lab__delete", {}]] as const)
    await expect(call(t, inp)).resolves.toMatchObject({ block: true });

  await expect(h2.run("plan_create", { goal: "核验影像", inputs: [asset.assetId], steps: [{ id: "s1", title: "核验", executor: "main", dependsOn: [] }] })).resolves.toMatchObject({ details: { status: "approved" } });
  await expect(call("geo_vector_io", { write: true })).resolves.toBeUndefined();
  await expect(call("mcp__lab__compute", { image: asset.assetId })).resolves.toBeUndefined();
  for (const [t, inp] of [["geo_index", { asset: display.assetId }], ["geo_band_stats", { asset: "view.png" }], ["mcp__lab__compute", { image: display.assetId }]] as const)
    await expect(call(t, inp)).resolves.toMatchObject({ block: true, reason: expect.stringContaining("display_only") });
  await expect(call("mcp__lab__preview", { image: display.assetId })).resolves.toBeUndefined();
  await expect(call("mcp__lab__compute", { image: asset.assetId, output_path: "view.png" })).resolves.toBeUndefined();
});

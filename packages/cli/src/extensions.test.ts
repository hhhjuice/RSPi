import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { STATIC_TOOL_CATALOG, upsertAsset } from "@rspi/core";
import { writeProjectFile } from "@rspi/core/paths";
import { savePlan } from "@rspi/core/tasks";
import { expect, test, vi } from "vitest";
import { extensionHarness } from "./__fixtures__/extension-harness.js";
import { buildExtensions } from "./extensions.js";

test("assembles the nine Pi factories in their hook dependency order", () => {
  const factories = buildExtensions();
  expect(factories.map((item) => item.name)).toEqual([
    "permission",
    "assets",
    "geo",
    "plan",
    "subagent",
    "memory",
    "report",
    "context",
    "prompt",
  ]);
  expect(factories.every((item) => typeof item.factory === "function")).toBe(true);
});

test("all registered extension tool schemas use cross-provider JSON Schema (object items and typed enums)", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rspi-schema-audit-"));
  try {
    const h = extensionHarness(buildExtensions().map(({ factory }) => factory), cwd);
    const issues: string[] = [];
    function visit(node: unknown, path: string) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((item, i) => visit(item, `${path}[${i}]`));
        return;
      }
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.items)) issues.push(`${path}.items must be an object, not tuple array`);
      if (Array.isArray(obj.enum) && typeof obj.type !== "string") {
        issues.push(`${path} enum must declare explicit type`);
      }
      if (obj.const !== undefined && typeof obj.type !== "string") {
        issues.push(`${path} const must declare explicit type`);
      }
      if (Array.isArray(obj.anyOf)) {
        if (obj.anyOf.length === 0) issues.push(`${path}.anyOf must not be empty`);
        for (const [i, branch] of obj.anyOf.entries()) {
          if (!branch || typeof branch !== "object" || typeof (branch as Record<string, unknown>).type !== "string") {
            issues.push(`${path}.anyOf[${i}] must declare explicit type`);
          }
        }
      }
      for (const [k, v] of Object.entries(obj)) visit(v, `${path}.${k}`);
    }
    for (const [name, parameters] of h.toolSchemas.entries()) {
      expect((parameters as { type?: unknown } | undefined)?.type, `${name} top-level type`).toBe("object");
      visit(parameters, name);
    }
    expect(h.toolSchemas.size).toBe(19);
    expect(issues).toEqual([]);
    const catalogIds = new Set(STATIC_TOOL_CATALOG.map((item) => item.id));
    const missingFromCatalog = Array.from(h.toolSchemas.keys()).filter((name) => !catalogIds.has(name));
    expect(missingFromCatalog).toEqual([]);

    // 反向校验：STATIC_TOOL_CATALOG 中全部 geo / workflow 扩展工具都在真实注册工具中存在
    const extensionCatalogIds = STATIC_TOOL_CATALOG.filter((item) =>
      item.group === "geo" || item.group === "workflow",
    ).map((item) => item.id);
    const missingFromExtensions = extensionCatalogIds.filter((id) => !h.toolSchemas.has(id));
    expect(missingFromExtensions).toEqual([]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("loads all nine extensions together without section collisions or hook conflicts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rspi-all-ext-"));
  const agentDir = join(cwd, "agent");
  const origArgv1 = process.argv[1];
  try {
    await mkdir(agentDir, { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    process.argv[1] = join(fileURLToPath(new URL("../../../resources/", import.meta.url)), "bin.js");
    await writeFile(join(cwd, "scene.tif"), "pixels");
    const asset = upsertAsset(cwd, { kind: "raster", localPath: "scene.tif", spatial: { frame: "pixel", crs: null } });
    writeProjectFile(cwd, ".pi/rspi/memory/project.md", "# 区域概况\n测试记忆。\n");

    const h = extensionHarness(buildExtensions().map(({ factory }) => factory), cwd);
    savePlan(h.writer, h.ctx, {
      taskId: "t-all",
      goal: "联合测试",
      status: "approved",
      inputs: [asset.assetId],
      revisions: [],
      steps: [{ id: "s1", title: "步骤一", executor: "main", dependsOn: [], status: "pending" }],
    });

    const systemPromptOptions: { customPrompt?: string; sections: Record<string, string> } = { sections: {} };
    await h.emit("before_agent_start", { systemPromptOptions });
    expect(systemPromptOptions.customPrompt).toContain("RSPi");
    expect(systemPromptOptions.customPrompt).not.toContain("plan_create");
    expect(systemPromptOptions.customPrompt).not.toContain("report_write");
    expect(systemPromptOptions.customPrompt).not.toContain("dispatch");
    expect(Object.keys(systemPromptOptions.sections)).toEqual(
      expect.arrayContaining(["rspi_assets", "rspi_task", "rspi_subagents", "rspi_memory", "rspi_env"]),
    );
    expect(h.tools.size).toBe(19);
    expect(new Set(h.commands.keys())).toEqual(new Set(["yolo", "plan", "memory"]));
  } finally {
    process.argv[1] = origArgv1;
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("规划守卫先于免审批生效，display_only 守卫持续拦截定量调用，计划批准后解除只读", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rspi-planning-hooks-"));
  try {
    const agentDir = join(cwd, "agent");
    await mkdir(agentDir);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    await writeFile(join(cwd, "scene.tif"), "pixels");
    await writeFile(join(cwd, "view.png"), "preview");
    const asset = upsertAsset(cwd, {
      kind: "raster",
      localPath: "scene.tif",
      dataRole: "quantitative",
      spatial: { frame: "pixel", crs: null },
    });
    const displayAsset = upsertAsset(cwd, {
      kind: "image",
      localPath: "view.png",
      dataRole: "display_only",
      producedBy: { tool: "geo_view", toolCallId: "v1" },
    });

    const factories = buildExtensions().filter(({ name }) => ["permission", "assets", "plan"].includes(name));
    const h = extensionHarness(factories.map(({ factory }) => factory), cwd);
    h.annotations.set("mcp__lab__inspect", { readOnlyHint: true });
    h.annotations.set("mcp__lab__preview", { readOnlyHint: true });
    h.annotations.set("mcp__lab__delete", { readOnlyHint: true, destructiveHint: true });
    const call = (toolName: string, input: object, toolCallId = "call") => h.emit("tool_call", { toolName, input, toolCallId });

    await h.command("yolo");
    await h.command("plan");

    // 只读规划模式下放行只读工具
    await expect(call("geo_vector_io", { write: false })).resolves.toBeUndefined();
    await expect(call("tool_search", {})).resolves.toBeUndefined();
    await expect(call("mcp__lab__inspect", { image: asset.assetId })).resolves.toBeUndefined();

    // 只读规划模式下阻止写入、标注与非只读/破坏性外部调用（即使已开启 yolo）
    for (const [tool, input] of [
      ["geo_vector_io", { write: true }],
      ["asset_annotate", { asset: asset.assetId }],
      ["mcp__lab__compute", { image: asset.assetId }],
      ["mcp__lab__delete", {}],
    ] as const) {
      await expect(call(tool, input)).resolves.toMatchObject({ block: true });
    }

    // 批准计划后解除只读规划模式
    await expect(h.run("plan_create", {
      goal: "核验影像",
      inputs: [asset.assetId],
      steps: [{ id: "s1", title: "核验", executor: "main", dependsOn: [] }],
    })).resolves.toMatchObject({ details: { status: "approved" } });

    await expect(call("geo_vector_io", { write: true })).resolves.toBeUndefined();
    await expect(call("mcp__lab__compute", { image: asset.assetId })).resolves.toBeUndefined();

    // 批准后 display_only 守卫仍拦截定量工具，但放行查看工具与输出字段
    for (const [tool, input] of [
      ["geo_index", { asset: displayAsset.assetId }],
      ["geo_band_stats", { asset: "view.png" }],
      ["mcp__lab__compute", { image: displayAsset.assetId }],
    ] as const) {
      await expect(call(tool, input)).resolves.toMatchObject({
        block: true,
        reason: expect.stringContaining("display_only"),
      });
    }
    await expect(call("mcp__lab__preview", { image: displayAsset.assetId })).resolves.toBeUndefined();
    await expect(
      call("mcp__lab__compute", { image: asset.assetId, output_path: "view.png" }),
    ).resolves.toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

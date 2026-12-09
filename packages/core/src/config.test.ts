import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isValidGlobalConfig, loadConfig } from "./config.js";

let workspace: string;
let agentDir: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "rspi-config-"));
  agentDir = join(workspace, "global");
  mkdirSync(agentDir);
  mkdirSync(join(workspace, ".pi"));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

it("loads independent defaults when both files are absent", () => {
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(errors).toEqual([]);
  expect("transfer" in config).toBe(false);
  expect("uploadConfirmBytes" in config.permissions).toBe(false);
  expect(config.imageBudget).toEqual({ keep: 3, slack: 3 });
  config.permissions.bashAllowlist.pop();
  expect(loadConfig({ workspace, agentDir }).config.permissions.bashAllowlist).toContain("du");
});

it("merges trusted nested overrides before validation and replaces arrays", () => {
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
    imageBudget: { keep: 5 }, permissions: { bashAllowlist: ["ls", "du"] },
    roles: { vision: "vision/default", title: "title/default" },
  }));
  writeFileSync(join(workspace, ".pi/rspi.json"), JSON.stringify({
    imageBudget: { slack: 0 }, permissions: { bashAllowlist: ["cat"] },
    roles: { title: "title/project" },
  }));
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(errors).toEqual([]);
  expect(config.imageBudget).toEqual({ keep: 5, slack: 0 });
  expect(config.permissions.bashAllowlist).toEqual(["cat"]);
  expect(config.roles).toEqual({ vision: "vision/default", title: "title/project" });
});

it("strictly rejects legacy transfer and uploadConfirmBytes fields", () => {
  expect(isValidGlobalConfig({ transfer: { servers: {} } })).toBe(false);
  expect(isValidGlobalConfig({ permissions: { uploadConfirmBytes: 1024 } })).toBe(false);

  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
    language: "en",
    transfer: { servers: {} },
  }));
  writeFileSync(join(workspace, ".pi/rspi.json"), JSON.stringify({
    permissions: {
      rules: [{ tool: "write", action: "deny" }],
      uploadConfirmBytes: 1024,
    },
  }));
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(config.language).toBe("zh-CN");
  expect(config.permissions.rules).toEqual([]);
  expect(errors.some((e) => e.includes(join(agentDir, "rspi.json")) && e.includes("/transfer"))).toBe(true);
  expect(
    errors.some((e) => e.includes(join(workspace, ".pi/rspi.json")) && e.includes("/permissions/uploadConfirmBytes")),
  ).toBe(true);
});

it("skips an unreadable project configuration unless trust was granted", () => {
  writeFileSync(join(agentDir, "rspi.json"), '{"language":"en"}');
  mkdirSync(join(workspace, ".pi/rspi.json"));
  expect(loadConfig({ workspace, agentDir })).toMatchObject({ config: { language: "en" }, errors: [] });
});

it.each(['{"permissions":{"rules":[{"tool":"bash","action":"unknown"}]}}', '{', '{"imageBudget":{"keep":-1}}'])(
  "reports unusable configuration and returns defaults for %s", (data) => {
    writeFileSync(join(workspace, ".pi/rspi.json"), data);
    const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
    expect(errors.join(" ")).toContain(join(workspace, ".pi/rspi.json"));
    expect(config.imageBudget.keep).toBe(3);
    expect(config.permissions.rules).toEqual([]);
  }
);

it.each(['{', '{"imageBudget":{"keep":-1}}'])(
  "preserves global deny rules when the project layer is invalid (%s)", (badProject) => {
    writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
      permissions: { rules: [{ tool: "write", action: "deny" }] },
    }));
    writeFileSync(join(workspace, ".pi/rspi.json"), badProject);
    const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
    expect(config.permissions.rules).toEqual([{ tool: "write", action: "deny" }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(join(workspace, ".pi/rspi.json"));
    expect(errors[0]).not.toContain(join(agentDir, "rspi.json"));
  }
);

it("applies a valid project layer after an invalid global layer", () => {
  writeFileSync(join(agentDir, "rspi.json"), '{"language":false}');
  writeFileSync(join(workspace, ".pi/rspi.json"), '{"language":"ja","imageBudget":{"keep":4}}');
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(config.language).toBe("ja");
  expect(config.imageBudget).toEqual({ keep: 4, slack: 3 });
  expect(errors.join(" ")).toContain(join(agentDir, "rspi.json"));
});

it("resolves each data root against its owning configuration and honors the Web host boundary", () => {
  writeFileSync(join(agentDir,"rspi.json"),JSON.stringify({web:{dataRoots:["imagery"]}}));
  writeFileSync(join(workspace,".pi/rspi.json"),JSON.stringify({web:{dataRoots:["local-data"]}}));
  expect(loadConfig({workspace,agentDir}).config.web.dataRoots).toEqual([join(agentDir,"imagery")]);
  expect(loadConfig({workspace,agentDir,trusted:true}).config.web.dataRoots).toEqual([join(workspace,"local-data")]);
  const previous = process.env.RSPI_WEB_DATA_ROOTS;
  try {
    process.env.RSPI_WEB_DATA_ROOTS=JSON.stringify([join(agentDir,"from-command")]);
    expect(loadConfig({workspace,agentDir,trusted:true}).config.web.dataRoots).toEqual([join(agentDir,"from-command")]);
  } finally {
    if (previous === undefined) delete process.env.RSPI_WEB_DATA_ROOTS; else process.env.RSPI_WEB_DATA_ROOTS=previous;
  }
});

it("reports both layers if neither can be applied", () => {
  writeFileSync(join(agentDir, "rspi.json"), "{");
  writeFileSync(join(workspace, ".pi/rspi.json"), "[]");
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(config.imageBudget).toEqual({ keep: 3, slack: 3 });
  expect(errors).toHaveLength(2);
  expect(errors[0]).toContain(join(agentDir, "rspi.json"));
  expect(errors[1]).toContain(join(workspace, ".pi/rspi.json"));
});

it("loads map settings with defaults and preserves other global settings when map is invalid", () => {
  const defaults = loadConfig({ workspace, agentDir });
  expect(defaults.errors).toEqual([]);
  expect(defaults.config.map).toEqual({ tiandituStyle: "img" });

  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
    map: { tiandituToken: "demo-key-123", tiandituStyle: "vec" },
  }));
  const loaded = loadConfig({ workspace, agentDir });
  expect(loaded.errors).toEqual([]);
  expect(loaded.config.map).toEqual({ tiandituToken: "demo-key-123", tiandituStyle: "vec" });

  const rules = [{ tool: "write", action: "deny" }];
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
    map: { tiandituToken: "", tiandituStyle: "ter" },
    permissions: { rules },
  }));
  const invalid = loadConfig({ workspace, agentDir });
  expect(invalid.errors.join(" ")).toContain("/map/");
  expect(invalid.config.map).toEqual({ tiandituStyle: "img" });
  expect(invalid.config.permissions.rules).toEqual(rules);
});

it("keeps inherited map settings and applies other trusted project overrides when project map is invalid", () => {
  const map = { tiandituToken: "global-key", tiandituStyle: "vec" };
  const rules = [{ tool: "write", action: "deny" }];
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({ map }));
  writeFileSync(join(workspace, ".pi/rspi.json"), JSON.stringify({
    map: { tiandituStyle: "ter" },
    permissions: { rules },
    web: { dataRoots: ["imagery"] },
  }));

  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(errors.join(" ")).toContain("/map/tiandituStyle");
  expect(config.map).toEqual(map);
  expect(config.permissions.rules).toEqual(rules);
  expect(config.web.dataRoots).toEqual([join(workspace, "imagery")]);
});

it("still strictly rejects a layer containing both map and legacy transfer or uploadConfirmBytes after stripping map", () => {
  writeFileSync(join(agentDir, "rspi.json"), JSON.stringify({
    map: { tiandituStyle: "ter" },
    language: "en",
    transfer: { servers: {} },
  }));
  writeFileSync(join(workspace, ".pi/rspi.json"), JSON.stringify({
    map: { tiandituStyle: "vec" },
    permissions: {
      rules: [{ tool: "write", action: "deny" }],
      uploadConfirmBytes: 1024,
    },
  }));
  const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
  expect(config.language).toBe("zh-CN");
  expect(config.map).toEqual({ tiandituStyle: "img" });
  expect(config.permissions.rules).toEqual([]);
  expect(errors.some((e) => e.includes(join(agentDir, "rspi.json")) && e.includes("/transfer"))).toBe(true);
  expect(
    errors.some((e) => e.includes(join(workspace, ".pi/rspi.json")) && e.includes("/permissions/uploadConfirmBytes")),
  ).toBe(true);
});

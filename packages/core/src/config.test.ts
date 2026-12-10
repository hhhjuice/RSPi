import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isValidGlobalConfig, loadConfig } from "./config.js";

let workspace: string, agentDir: string;
const writeGlobal = (data: unknown) => writeFileSync(join(agentDir, "rspi.json"), typeof data === "string" ? data : JSON.stringify(data));
const writeProj = (data: unknown) => writeFileSync(join(workspace, ".pi/rspi.json"), typeof data === "string" ? data : JSON.stringify(data));

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "rspi-config-"));
  agentDir = join(workspace, "global");
  mkdirSync(agentDir);
  mkdirSync(join(workspace, ".pi"));
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

it("loads independent defaults, merges trusted overrides, replaces arrays, and resolves dataRoots", () => {
  const def = loadConfig({ workspace, agentDir, trusted: true });
  expect(def.errors).toEqual([]);
  expect("transfer" in def.config).toBe(false);
  expect("uploadConfirmBytes" in def.config.permissions).toBe(false);
  expect(def.config.imageBudget).toEqual({ keep: 3, slack: 3 });
  expect(def.config.map).toEqual({ tiandituStyle: "img" });
  def.config.permissions.bashAllowlist.pop();
  expect(loadConfig({ workspace, agentDir }).config.permissions.bashAllowlist).toContain("du");

  writeGlobal({ imageBudget: { keep: 5 }, permissions: { bashAllowlist: ["ls", "du"] }, roles: { vision: "v/1", title: "t/g" }, web: { dataRoots: ["imagery"] }, map: { tiandituToken: "k1", tiandituStyle: "vec" } });
  writeProj({ imageBudget: { slack: 0 }, permissions: { bashAllowlist: ["cat"] }, roles: { title: "t/p" }, web: { dataRoots: ["local-data"] } });
  expect(loadConfig({ workspace, agentDir }).config.web.dataRoots).toEqual([join(agentDir, "imagery")]);
  const merged = loadConfig({ workspace, agentDir, trusted: true });
  expect(merged.errors).toEqual([]);
  expect(merged.config).toMatchObject({ imageBudget: { keep: 5, slack: 0 }, permissions: { bashAllowlist: ["cat"] }, roles: { vision: "v/1", title: "t/p" }, map: { tiandituToken: "k1", tiandituStyle: "vec" }, web: { dataRoots: [join(workspace, "local-data")] } });

  const prev = process.env.RSPI_WEB_DATA_ROOTS;
  try {
    process.env.RSPI_WEB_DATA_ROOTS = JSON.stringify([join(agentDir, "from-cmd")]);
    expect(loadConfig({ workspace, agentDir, trusted: true }).config.web.dataRoots).toEqual([join(agentDir, "from-cmd")]);
  } finally {
    if (prev === undefined) delete process.env.RSPI_WEB_DATA_ROOTS; else process.env.RSPI_WEB_DATA_ROOTS = prev;
  }
});

it("strictly rejects legacy transfer/uploadConfirmBytes even alongside invalid map, and skips untrusted project dir", () => {
  expect(isValidGlobalConfig({ transfer: { servers: {} } })).toBe(false);
  expect(isValidGlobalConfig({ permissions: { uploadConfirmBytes: 1024 } })).toBe(false);

  writeGlobal({ language: "en", map: { tiandituStyle: "ter" }, transfer: { servers: {} } });
  writeProj({ map: { tiandituStyle: "vec" }, permissions: { rules: [{ tool: "write", action: "deny" }], uploadConfirmBytes: 1024 } });
  const res = loadConfig({ workspace, agentDir, trusted: true });
  expect(res.config).toMatchObject({ language: "zh-CN", map: { tiandituStyle: "img" }, permissions: { rules: [] } });
  expect(res.errors.some((e) => e.includes(join(agentDir, "rspi.json")) && e.includes("/transfer"))).toBe(true);
  expect(res.errors.some((e) => e.includes(join(workspace, ".pi/rspi.json")) && e.includes("/permissions/uploadConfirmBytes"))).toBe(true);

  rmSync(join(workspace, ".pi/rspi.json"));
  writeGlobal({ language: "en" });
  mkdirSync(join(workspace, ".pi/rspi.json"));
  expect(loadConfig({ workspace, agentDir })).toMatchObject({ config: { language: "en" }, errors: [] });
});

it.each(['{"permissions":{"rules":[{"tool":"bash","action":"unknown"}]}}', "{", '{"imageBudget":{"keep":-1}}'])(
  "preserves global deny rules and reports invalid project layer %s",
  (bad) => {
    writeGlobal({ permissions: { rules: [{ tool: "write", action: "deny" }] } });
    writeProj(bad);
    const { config, errors } = loadConfig({ workspace, agentDir, trusted: true });
    expect(config.permissions.rules).toEqual([{ tool: "write", action: "deny" }]);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.every((e) => e.includes(join(workspace, ".pi/rspi.json")))).toBe(true);
  },
);

it("applies valid project over invalid global, reports both bad layers, and isolates invalid map", () => {
  writeGlobal('{"language":false}');
  writeProj('{"language":"ja","imageBudget":{"keep":4}}');
  const mixed = loadConfig({ workspace, agentDir, trusted: true });
  expect(mixed.config).toMatchObject({ language: "ja", imageBudget: { keep: 4, slack: 3 } });
  expect(mixed.errors.join(" ")).toContain(join(agentDir, "rspi.json"));

  writeGlobal("{"); writeProj("[]");
  const bothBad = loadConfig({ workspace, agentDir, trusted: true });
  expect(bothBad.errors).toHaveLength(2);

  const rules = [{ tool: "write", action: "deny" }];
  writeGlobal({ map: { tiandituToken: "", tiandituStyle: "ter" }, permissions: { rules } });
  rmSync(join(workspace, ".pi/rspi.json"));
  const badGlobalMap = loadConfig({ workspace, agentDir });
  expect(badGlobalMap.errors.join(" ")).toContain("/map/");
  expect(badGlobalMap.config).toMatchObject({ map: { tiandituStyle: "img" }, permissions: { rules } });

  const goodMap = { tiandituToken: "g-key", tiandituStyle: "vec" };
  writeGlobal({ map: goodMap });
  writeProj({ map: { tiandituStyle: "ter" }, permissions: { rules }, web: { dataRoots: ["imagery"] } });
  const badProjMap = loadConfig({ workspace, agentDir, trusted: true });
  expect(badProjMap.errors.join(" ")).toContain("/map/tiandituStyle");
  expect(badProjMap.config).toMatchObject({ map: goodMap, permissions: { rules }, web: { dataRoots: [join(workspace, "imagery")] } });
});

it("isolates cache keys between undefined and empty RSPI_WEB_DATA_ROOTS so invalid empty string fails closed", () => {
  writeGlobal({ web: { dataRoots: ["imagery"] } });
  const prev = process.env.RSPI_WEB_DATA_ROOTS;
  try {
    delete process.env.RSPI_WEB_DATA_ROOTS;
    const unset = loadConfig({ workspace, agentDir, trusted: true });
    expect(unset.errors).toEqual([]);
    expect(unset.config.web.dataRoots).toEqual([join(agentDir, "imagery")]);

    process.env.RSPI_WEB_DATA_ROOTS = "";
    const empty = loadConfig({ workspace, agentDir, trusted: true });
    expect(empty.config.web.dataRoots).toEqual([]);
    expect(empty.errors).toContain("RSPI_WEB_DATA_ROOTS 格式错误");

    delete process.env.RSPI_WEB_DATA_ROOTS;
    const restored = loadConfig({ workspace, agentDir, trusted: true });
    expect(restored.errors).toEqual([]);
    expect(restored.config.web.dataRoots).toEqual([join(agentDir, "imagery")]);
  } finally {
    if (prev === undefined) delete process.env.RSPI_WEB_DATA_ROOTS; else process.env.RSPI_WEB_DATA_ROOTS = prev;
  }
});

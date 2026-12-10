import { describe, expect, it } from "vitest";
import {
  BUILTIN_SUBAGENT_NAMES, isBuiltinSubagentName, parseSubagentMarkdown,
  serializeSubagentMarkdown, STATIC_TOOL_CATALOG,
} from "./index.js";

describe("STATIC_TOOL_CATALOG & subagent-roles", () => {
  it("keeps unique static catalog IDs and recognizes builtin role names", () => {
    const ids = STATIC_TOOL_CATALOG.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["geo_*", "mcp__*", "read", "geo_inspect", "dispatch", "report_write"]) expect(ids).toContain(id);
    expect(ids).not.toContain("asset_stage");
    for (const name of BUILTIN_SUBAGENT_NAMES) expect(isBuiltinSubagentName(name)).toBe(true);
    expect(isBuiltinSubagentName("custom-agent")).toBe(false);
  });

  it("round-trips frontmatter with special chars, numeric YAML scalars, inline/block lists & comments", () => {
    const role = {
      name: "ndvi-helper", description: '分析：含冒号与 # 井号和 "引号" 的说明',
      tools: ["read", "geo_*", "mcp__demo__*"], model: "openai/gpt-4.1:mini", maxTurns: 24,
      prompt: "第一行指令。\n\n第二行指令。",
    };
    const serialized = serializeSubagentMarkdown(role);
    expect(serialized).toContain('description: "分析：含冒号与 # 井号和 \\"引号\\" 的说明"');
    expect(parseSubagentMarkdown(serialized, "ndvi-helper")).toEqual(role);

    const numeric = { name: "123", description: "123", tools: ["*"], model: "123", maxTurns: 10, prompt: "Inspect." };
    expect(parseSubagentMarkdown(serializeSubagentMarkdown(numeric), "123")).toEqual(numeric);

    expect(parseSubagentMarkdown("---\nname: inline-agent # comment\ndescription: Inline\ntools: [read, \"geo_*\", 'asset_info'] # tools\nmaxTurns: 12 # budget\n---\nPrompt")).toMatchObject({
      name: "inline-agent", tools: ["read", "geo_*", "asset_info"], maxTurns: 12,
    });
    expect(parseSubagentMarkdown("---\nname: block-agent\ntools:\n  - read # inspect\n  - geo_view\n---\nPrompt")).toMatchObject({
      name: "block-agent", tools: ["read", "geo_view"], maxTurns: 30,
    });
    expect(parseSubagentMarkdown("---\nname: multiline-agent\ndescription: |\n  第一行说明\n  第二行说明\ntools:\n  - read\n  - geo_*\n---\nPrompt body")).toMatchObject({
      name: "multiline-agent", description: "第一行说明\n第二行说明", tools: ["read", "geo_*"], maxTurns: 30, prompt: "Prompt body",
    });
    expect(parseSubagentMarkdown('---\nname: quoted-comma\ndescription: "A, B: C"\ntools: ["read", "geo_*"]\n---\nBody')).toMatchObject({
      name: "quoted-comma", description: "A, B: C", tools: ["read", "geo_*"],
    });
  });

  it.each([
    () => serializeSubagentMarkdown({ name: "../escape", description: "b", tools: ["read"], maxTurns: 10, prompt: "hi" }),
    () => serializeSubagentMarkdown({ name: "bad-tools", description: "b", tools: ["read;rm -rf /"], maxTurns: 10, prompt: "hi" }),
    () => serializeSubagentMarkdown({ name: "bad-0", description: "b", tools: ["read"], maxTurns: 0, prompt: "hi" }),
    () => serializeSubagentMarkdown({ name: "bad-hi", description: "b", tools: ["read"], maxTurns: 999, prompt: "hi" }),
    () => parseSubagentMarkdown("---\nname: mismatch\ntools: read\n---\nHello", "expected"),
    () => parseSubagentMarkdown("---\nname: empty\ntools: read\n---\n   "),
    () => parseSubagentMarkdown('---\nname: bad-comma\ntools: ["read,geo_*"]\n---\nHello'),
  ])("rejects invalid role definitions (%#)", (fn) => expect(fn).toThrow());
});

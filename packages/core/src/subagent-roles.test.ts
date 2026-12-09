import { describe, expect, it } from "vitest";
import {
  BUILTIN_SUBAGENT_NAMES,
  isBuiltinSubagentName,
  parseSubagentMarkdown,
  serializeSubagentMarkdown,
  STATIC_TOOL_CATALOG,
} from "./index.js";

describe("STATIC_TOOL_CATALOG", () => {
  it("contains unique IDs across all static groups", () => {
    const ids = STATIC_TOOL_CATALOG.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("geo_*");
    expect(ids).toContain("mcp__*");
    expect(ids).toContain("read");
    expect(ids).toContain("geo_inspect");
    expect(ids).toContain("dispatch");
    expect(ids).toContain("report_write");
    expect(ids).not.toContain("asset_stage");
  });
});

describe("subagent-roles", () => {
  it("recognizes builtin subagent names", () => {
    for (const name of BUILTIN_SUBAGENT_NAMES) {
      expect(isBuiltinSubagentName(name)).toBe(true);
    }
    expect(isBuiltinSubagentName("custom-agent")).toBe(false);
  });

  it("round-trips frontmatter with special characters, model and tools", () => {
    const role = {
      name: "ndvi-helper",
      description: "分析：含冒号与 # 井号和 \"引号\" 的说明",
      tools: ["read", "geo_*", "mcp__demo__*"],
      model: "openai/gpt-4.1:mini",
      maxTurns: 24,
      prompt: "第一行指令。\n\n第二行指令。",
    };
    const serialized = serializeSubagentMarkdown(role);
    expect(serialized).toContain('description: "分析：含冒号与 # 井号和 \\"引号\\" 的说明"');
    const parsed = parseSubagentMarkdown(serialized, "ndvi-helper");
    expect(parsed).toEqual(role);
  });

  it("parses legacy YAML tool lists and ignores inline comments", () => {
    const inline = `---
name: inline-agent # existing role
description: Inline list
tools: [read, "geo_*", 'asset_info'] # allowed tools
maxTurns: 12 # turn budget
---
Prompt body`;
    expect(parseSubagentMarkdown(inline)).toMatchObject({
      name: "inline-agent",
      tools: ["read", "geo_*", "asset_info"],
      maxTurns: 12,
    });

    const block = `---
name: block-agent
tools:
  - read # inspection only
  - geo_view
---
Prompt body`;
    expect(parseSubagentMarkdown(block)).toMatchObject({
      name: "block-agent",
      tools: ["read", "geo_view"],
      maxTurns: 30,
    });
  });

  it("preserves YAML-like strings and wildcard tools when saving", () => {
    const role = { name: "123", description: "123", tools: ["*"], model: "123", maxTurns: 10, prompt: "Inspect." };
    expect(parseSubagentMarkdown(serializeSubagentMarkdown(role), role.name)).toEqual(role);
  });

  it("rejects invalid role names, tools, turns, and missing prompt", () => {
    expect(() =>
      serializeSubagentMarkdown({
        name: "../escape",
        description: "bad",
        tools: ["read"],
        maxTurns: 10,
        prompt: "hi",
      }),
    ).toThrow();
    expect(() =>
      serializeSubagentMarkdown({
        name: "bad-tools",
        description: "bad",
        tools: ["read;rm -rf /"],
        maxTurns: 10,
        prompt: "hi",
      }),
    ).toThrow();
    expect(() =>
      serializeSubagentMarkdown({
        name: "bad-turns",
        description: "bad",
        tools: ["read"],
        maxTurns: 0,
        prompt: "hi",
      }),
    ).toThrow();
    expect(() =>
      serializeSubagentMarkdown({
        name: "bad-turns-high",
        description: "bad",
        tools: ["read"],
        maxTurns: 999,
        prompt: "hi",
      }),
    ).toThrow();
    expect(() =>
      parseSubagentMarkdown("---\nname: mismatch\ntools: read\n---\nHello", "expected"),
    ).toThrow();
    expect(() => parseSubagentMarkdown("---\nname: empty\ntools: read\n---\n   ")).toThrow();
  });
});

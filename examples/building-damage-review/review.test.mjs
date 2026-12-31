import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSessionCollaborationMode } from "../../packages/core/dist/index.js";
import buildingReview from "./review.mjs";

function registerTools() {
  const tools = new Map();
  const pi = {
    on() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    getAllTools: () => [],
    getActiveTools: () => [],
    setActiveTools() {},
  };
  buildingReview(pi);
  return tools;
}

function makeWorkspace(uploadRoot) {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-bdr-review-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "building-review.json"), JSON.stringify({ uploadRoot }) + "\n");
  return cwd;
}

test("review_prepare rejects root, empty, and double-slash uploadRoot settings", async () => {
  const tools = registerTools();
  const prepare = tools.get("review_prepare");
  for (const bad of ["", "/", "///", "//evil/share", "/a/../b"]) {
    const cwd = makeWorkspace(bad);
    try {
      const ctx = {
        cwd,
        isProjectTrusted: () => true,
        sessionManager: { getSessionId: () => "s1" },
        tools: [],
        executeTool: async () => { throw new Error("should not reach executeTool"); },
      };
      await assert.rejects(
        prepare.execute("id", { scene_id: "demo01", percent: 100 }, undefined, undefined, ctx),
        /服务端上传目录设置无效/,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("review tools refuse execution when project is untrusted or in plan mode", async () => {
  const tools = registerTools();
  const prepare = tools.get("review_prepare");
  const sessionManager = { getSessionId: () => "s1" };
  await assert.rejects(
    prepare.execute("id", { scene_id: "demo01", percent: 100 }, undefined, undefined, {
      cwd: process.cwd(), isProjectTrusted: () => false, sessionManager, tools: [],
    }),
    /可信/,
  );
  setSessionCollaborationMode(sessionManager, "plan");
  await assert.rejects(
    prepare.execute("id", { scene_id: "demo01", percent: 100 }, undefined, undefined, {
      cwd: process.cwd(), isProjectTrusted: () => true, sessionManager, tools: [],
    }),
    /默认模式/,
  );
});

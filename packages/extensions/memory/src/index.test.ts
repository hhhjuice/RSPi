import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerPath, openDatabase } from "@rspi/core";
import { expect, test, vi } from "vitest";
import { extensionHarness } from "../../../cli/src/__fixtures__/extension-harness.js";
import memory from "./index.js";

test("replaces only the named heading, emits a file notification and searches project memory", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-memory-"));
  try {
    const h = extensionHarness(memory, cwd);
    await h.run("memory_write", { file: "datasets.md", title: "影像", text: "旧值", source: "勘查" });
    await h.run("memory_write", { file: "datasets.md", title: "坐标", text: "UTM", source: "a1" });
    await h.run("memory_write", {
      file: "datasets.md",
      title: "影像",
      text: "Sentinel-2",
      source: "a2",
      mode: "replace",
    });
    const out = (await h.run("memory_view", { file: "datasets.md" })).content;
    expect(JSON.stringify(out)).toContain("Sentinel-2");
    expect(JSON.stringify(out)).toContain("UTM");
    expect(JSON.stringify(out)).not.toContain("旧值");
    expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-memory", data: { path: "datasets.md" } });
    expect(JSON.stringify((await h.run("memory_search", { query: "Sentinel" })).details)).toContain(
      "datasets.md",
    );
    await expect(
      h.run("memory_write", { file: "../project.md", title: "x", text: "y", source: "user" }),
    ).rejects.toThrow();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("启动后补齐其他会话，跨次启动只读新增行，忽略符号链接和未写完的末行", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-history-"));
  const dir = join(cwd, ".pi/sessions");
  const path = join(dir, "previous.jsonl");
  const header = JSON.stringify({ type: "session", version: 3, id: "old-session", cwd });
  const message = (id: string, text: string) =>
    JSON.stringify({ type: "message", id, message: { role: "user", content: [{ type: "text", text }] } });
  const entry1 = message("e1", "Sentinel—observation of 洪水淹没范围");
  const entry2 = message("e2", "后续独立观测");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, [header, entry1, ""].join("\n") + entry2.slice(0, 25));
    writeFileSync(
      join(cwd, "outside.jsonl"),
      [header.replace("old-session", "external"), message("e0", "external-only")].join("\n"),
    );
    symlinkSync(join(cwd, "outside.jsonl"), join(dir, "link.jsonl"));
    writeFileSync(
      join(dir, "legacy.jsonl"),
      [
        JSON.stringify({ type: "session", id: "v1", cwd }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "historical record" }] },
        }),
      ].join("\n") + "\n",
    );
    const imageMessage = {
      type: "message",
      id: "img",
      message: {
        role: "user",
        content: [
          { type: "image", mimeType: "image/png", data: "A".repeat(9 * 1024 * 1024) },
          { type: "text", text: "large attachment question" },
        ],
      },
    };
    writeFileSync(
      join(dir, "image.jsonl"),
      [header.replace("old-session", "images"), JSON.stringify(imageMessage)].join("\n") + "\n",
    );
    let h = extensionHarness(memory, cwd);
    await h.emit("session_start", {});
    const hits = async (query: string) =>
      (
        (await h.run("memory_search", { query })).details as {
          hits: Array<{ sessionId: string; entryId: string; text: string }>;
        }
      ).hits;
    expect(await hits("Sentinel observation")).toMatchObject([{ sessionId: "old-session", entryId: "e1" }]);
    expect(await hits("水淹")).toMatchObject([{ entryId: "e1" }]);
    expect(await hits("external-only")).toEqual([]);
    expect(await hits("large attachment")).toMatchObject([{ entryId: "img" }]);
    expect(await hits("historical record")).toMatchObject([{ sessionId: "v1", entryId: undefined }]);
    expect(await hits('OR "quoted"')).toEqual([]);
    const check = () => {
      const db = openDatabase(ledgerPath(cwd), { readOnly: true });
      try {
        return db.prepare("SELECT offset,bytes FROM memory_history_files WHERE path=?").get("previous.jsonl");
      } finally {
        db.close();
      }
    };
    const probe = await open(path);
    const handlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const reads = vi.spyOn(handlePrototype, "read");
    try {
      h = extensionHarness(memory, cwd);
      await h.emit("session_start", {});
      expect(await hits("Sentinel")).toHaveLength(1);
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
    const before = check();
    expect(before?.offset).toBe(Buffer.byteLength(header + "\n" + entry1 + "\n"));
    appendFileSync(path, entry2.slice(25) + "\n");
    h = extensionHarness(memory, cwd);
    await h.emit("session_start", {});
    expect(await hits("独立")).toMatchObject([{ entryId: "e2" }]);
    expect(await hits("Sentinel")).toHaveLength(1);
    const after = check();
    expect(after?.offset).toBe(after?.bytes);
    writeFileSync(path, header + "\n" + message("e3", "revised only") + "\n");
    h = extensionHarness(memory, cwd);
    await h.emit("session_start", {});
    expect(await hits("revised only")).toMatchObject([{ entryId: "e3" }]);
    expect(await hits("Sentinel")).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("无 FTS5 的旧账本保留中文子串搜索；当前会话的持久消息按 ID 去重", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-memory-plain-"));
  try {
    const db = openDatabase(ledgerPath(cwd));
    db.exec("DROP TABLE sessions_fts; CREATE TABLE sessions_fts(session_id TEXT,entry_id TEXT,content TEXT)");
    db.close();
    const h = extensionHarness(memory, cwd);
    await h.emit("session_start", {});
    Object.assign(h.ctx.sessionManager, { getSessionFile: () => join(cwd, ".pi/sessions/current.jsonl") });
    h.entries.push({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "水面边界待核验", timestamp: Date.now() },
    });
    await h.emit("turn_end", {});
    await h.emit("agent_settled", {});
    expect((await h.run("memory_search", { query: "面边" })).details).toMatchObject({
      hits: [{ sessionId: "session", entryId: "m1" }],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("父会话结束仅在启用并有可用证据时调用配置模型，写入有来源的经验", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rspi-reflect-"));
  const h = extensionHarness(memory, cwd);
  const stream = vi.fn(() => ({
    result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '["先核验影像的 CRS。"]' }] }),
  }));
  try {
    vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
    mkdirSync(join(cwd, "agent"));
    Object.assign(h.ctx, {
      model: { id: "fixture", provider: "test" },
      modelRegistry: { streamSimple: stream },
    });
    Object.assign(h.ctx.sessionManager, { getSessionFile: () => join(cwd, ".pi/sessions/current.jsonl") });
    const stamp = new Date().toISOString();
    const event = (role: string, text: string) => ({
      type: "message",
      id: role,
      parentId: null,
      timestamp: stamp,
      message: { role, stopReason: "stop", content: [{ type: "text", text }], timestamp: Date.now() },
    });
    h.entries.push(
      event("user", "如何核验？") as (typeof h.entries)[number],
      event("assistant", "比对坐标系。") as (typeof h.entries)[number],
    );
    await h.emit("session_shutdown", { reason: "quit" });
    expect(stream).not.toHaveBeenCalled();
    writeFileSync(join(cwd, "agent/rspi.json"), JSON.stringify({ memory: { reflectOnSessionEnd: true } }));
    for (const reason of ["reload", "fork"]) await h.emit("session_shutdown", { reason });
    expect(stream).not.toHaveBeenCalled();
    vi.stubEnv("RSPI_SUBAGENT", "1");
    await h.emit("session_shutdown", { reason: "quit" });
    vi.stubEnv("RSPI_SUBAGENT", "0");
    expect(stream).not.toHaveBeenCalled();
    await h.emit("session_shutdown", { reason: "quit" });
    const response = await h.run("memory_view", { file: "lessons.md" });
    expect(JSON.stringify(response.content)).toContain("先核验影像的 CRS。");
    expect(JSON.stringify(response.content)).toContain("来源 会话 session");
    expect(h.entries.at(-1)).toMatchObject({ customType: "rspi-memory" });
    await h.emit("session_shutdown", { reason: "quit" });
    expect(stream).toHaveBeenCalledTimes(1);
    h.entries.push(event("assistant", "新证据") as (typeof h.entries)[number]);
    stream.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    await expect(h.emit("session_shutdown", { reason: "new" })).resolves.toBeUndefined();
    Object.assign(h.ctx, { model: undefined });
    await h.emit("session_shutdown", { reason: "quit" });
    expect(stream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify((await h.run("memory_view", { file: "lessons.md" })).content)).toContain(
      "先核验影像的 CRS。",
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
});

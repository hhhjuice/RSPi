import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { WsServerMessage } from "@rspi/protocol";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import dialogLifecycle, { dialogFinished, dialogOpening } from "./dialog-lifecycle.js";
import { SessionPool } from "./pool.js";

const cliPath = fileURLToPath(new URL("./__fixtures__/rpc.mjs", import.meta.url));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function setup(options: {
  idleTtlMs?: number;
  bufferSize?: number;
  generateTitle?: import("./auto-title.js").SessionTitleGenerator;
} = {}) {
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-session-")));
  const target = { rootPath, sessionFile: join(rootPath, "session.jsonl"), id: "s" };
  const pool = new SessionPool({ cliPath, agentDir: rootPath, maxSessions: 1, ...options });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  return { pool, target, rootPath };
}

it("shares startup, enforces capacity, and releases the slot after close or exit", async () => {
  const { pool, target, rootPath } = await setup();
  const a = pool.open(target);
  const b = pool.open(target);
  await expect(pool.open({ ...target, id: "other" })).rejects.toMatchObject({ status: 503 });
  const [session, copy] = await Promise.all([a, b]);
  expect(session).toBe(copy);
  const starts = (await readFile(join(rootPath, "start.log"), "utf8")).trim().split("\n");
  expect(starts.map((line) => JSON.parse(line))).toEqual([{
    args: ["--mode", "rpc", "--extension", fileURLToPath(new URL("./dialog-lifecycle.ts", import.meta.url)), "--session", target.sessionFile],
    cwd: rootPath, agent: rootPath,
  }]);
  const replaced = Promise.all([pool.close(target.id), pool.close(target.id)]);
  await replaced;
  const fresh = await pool.open(target);
  await expect(fresh.dispatch({ type: "prompt", text: "exit" })).rejects.toThrow();
  await expect.poll(() => fresh.state.status).toBe("reclaimed");
  expect(await pool.open(target)).not.toBe(fresh);
});

it("preserves prompt fields, cumulative usage and idle after settled precedes acknowledgement", async () => {
  const { pool, target } = await setup();
  const session = await pool.open(target);
  const images = [{ type: "image" as const, mimeType: "image/png", data: "AA==" }];
  await session.dispatch({ type: "prompt", text: "look", attachments: ["asset-a", "asset-b"], images, mode: "steer" });
  const { entries } = await session.getEntries();
  expect(entries[0]).toMatchObject({ data: { message: expect.stringMatching(/look\s+@asset-a\s+@asset-b/), images, streamingBehavior: "steer" } });
  await expect.poll(() => session.state).toMatchObject({ status: "idle", usage: { tokens: { total: 3 }, cost: 0.01 }, model: { provider: "p", modelId: "m" } });
});

it("keeps all four dialogs pending while offline and accepts only the first valid reply", async () => {
  const { pool, target, rootPath } = await setup({ idleTtlMs: 100 });
  const session = await pool.open(target);
  await session.dispatch({ type: "prompt", text: "dialogs" });
  await delay(180);
  expect(session.state.status).not.toBe("reclaimed");
  const frames: WsServerMessage[] = [];
  await session.subscribe(undefined, (m) => frames.push(m));
  expect(frames.flatMap(m => m.type === "ui_request" ? [m.request.method] : [])).toEqual(["select", "confirm", "input", "editor"]);
  await expect(session.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: "select", value: "B" } })).rejects.toMatchObject({ status: 400 });
  const reply = { type: "ui_response" as const, response: { type: "extension_ui_response" as const, id: "select", value: "A" } };
  const results = await Promise.allSettled([session.dispatch(reply), session.dispatch(reply)]);
  expect(results.some(r => r.status === "fulfilled")).toBe(true);
  for (const id of ["confirm", "input", "editor"]) {
    await session.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id, cancelled: true } });
  }
  await expect.poll(async () => (await readFile(join(rootPath, "answers.log"), "utf8")).trim().split("\n").length).toBe(4);
  expect(frames.filter(m => m.type === "ui_resolved")).toHaveLength(4);
  await expect.poll(() => session.state.status).toBe("reclaimed");
});

it("does not reclaim a running agent between agent_end and agent_settled", async () => {
  const { pool, target } = await setup({ idleTtlMs: 100 });
  const s = await pool.open(target);
  await s.dispatch({ type: "prompt", text: "hang" });
  await delay(180);
  expect(s.state.status).toBe("running");
  await s.dispatch({ type: "abort" });
  await expect.poll(() => s.state.status).toBe("reclaimed");
});

it("replays the ring or persisted entries, then delivers concurrent events in sequence", async () => {
  const { pool, target, rootPath } = await setup({ bufferSize: 3 });
  const s = await pool.open(target);
  const messages: WsServerMessage[] = [];
  const stop = await s.subscribe(undefined, (m) => messages.push(m));
  await s.dispatch({ type: "prompt", text: "first" });
  const first = messages.filter(m => m.type === "event");
  expect(first.map(m => m.payload.type)).toEqual(["entry_appended", "agent_settled"]);
  stop();
  await s.dispatch({ type: "prompt", text: "second" });
  const replay: WsServerMessage[] = [];
  const detach = await s.subscribe(first[1].seq, (m) => replay.push(m));
  expect(replay.filter(m => m.type === "event").every(m => m.replayed)).toBe(true);
  expect(replay.filter(m => m.type === "event").map(m => m.seq)).toEqual([first[1].seq + 1, first[1].seq + 2]);
  detach();
  await s.dispatch({ type: "prompt", text: "third" });
  replay.length = 0;
  const subscribing = s.subscribe(first[1].seq, (m) => replay.push(m), "1");
  await expect.poll(async () => readFile(join(rootPath, "reads.log"), "utf8"), { interval: 2 }).toContain('"since":"1"');
  await s.dispatch({ type: "prompt", text: "fourth" });
  await subscribing;
  const history = replay.find(m => m.type === "history");
  expect(history).toMatchObject({ entries: [{ id: "2" }, { id: "3" }], leafId: "3" });
  expect(replay.filter(m => m.type === "event").map(m => m.seq)).toEqual([first[1].seq + 5, first[1].seq + 6]);
});

it("releases a completed manual compaction even without an agent_settled event", async () => {
  const { pool, target } = await setup({ idleTtlMs: 90 });
  const s = await pool.open(target);
  await s.dispatch({ type: "compact" });
  expect(s.state.status).toBe("idle");
  await expect.poll(() => s.state.status).toBe("reclaimed");
});

it("rejects overlapping compact commands and leaves abort available", async () => {
  const { pool, target } = await setup();
  const s = await pool.open(target);
  const frames: WsServerMessage[] = [];
  await s.subscribe(undefined, m => frames.push(m));
  const first = s.dispatch({ type: "compact", customInstructions: "wait for abort" });
  void first.catch(() => {});
  try {
    await expect.poll(() => frames.some(m => m.type === "event" && m.payload.type === "compaction_start")).toBe(true);
    await expect(s.dispatch({ type: "compact" })).rejects.toMatchObject({ status: 409 });
    await s.dispatch({ type: "abort" });
    await first;
  } finally {
    if (s.state.status === "running") await s.dispatch({ type: "abort" }).catch(() => {});
  }
  expect(frames.filter(m => m.type === "event" && m.payload.type === "compaction_start")).toHaveLength(1);
  await s.dispatch({ type: "compact" });
});

it("peeks without spawning and closes project sessions including a session still starting", async () => {
  const { pool, target } = await setup();
  expect(pool.peek(target.id)).toBeUndefined();
  const starting = pool.open(target);
  const closing = pool.closeProject(target.rootPath);
  expect(pool.peek(target.id)).toBeUndefined();
  await Promise.allSettled([starting, closing]);
  const reopened = await pool.open(target);
  expect(pool.peek(target.id)).toBe(reopened);
  await pool.closeProject(target.rootPath);
  expect(reopened.state.status).toBe("reclaimed");
});

it("does not reopen a closing session when its project authorization is withdrawn", async () => {
  const { pool, target, rootPath } = await setup();
  const current = await pool.open(target);
  const closing = pool.close(target.id);
  const registration = new AbortController();
  const opening = pool.open(target, registration.signal);
  registration.abort(new Error("project removed"));
  await expect(opening).rejects.toThrow("project removed");
  await closing;
  expect(current.state.status).toBe("reclaimed");
  expect(pool.peek(target.id)).toBeUndefined();
  expect((await readFile(join(rootPath, "start.log"), "utf8")).trim().split("\n")).toHaveLength(1);
});

it("restores all entries for an unknown sequence from another process", async () => {
  const { pool, target } = await setup();
  const s = await pool.open(target);
  await s.dispatch({ type: "prompt", text: "existing" });
  const frames: WsServerMessage[] = [];
  await s.subscribe(Number.MAX_SAFE_INTEGER, message => frames.push(message));
  expect(frames.find(m => m.type === "history")).toMatchObject({ entries: [{ id: "1" }] });
});

it("recovers an invalid entry cursor and stops delivery when a replaying socket disconnects", async () => {
  const { pool, target } = await setup();
  const s = await pool.open(target);
  await s.dispatch({ type: "prompt", text: "existing" });
  const frames: WsServerMessage[] = [];
  const cancel = new AbortController();
  const replay = s.subscribe(0, message => frames.push(message), undefined, cancel.signal);
  cancel.abort();
  await replay;
  expect(frames).toEqual([]);
  await s.subscribe(0, message => frames.push(message), "unknown");
  expect(frames.find(m => m.type === "history")).toMatchObject({ entries: [{ id: "1" }] });
});

it("resumes a real Pi session and answers its extension dialog while the prompt is pending", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  cleanups.push(async () => { vi.unstubAllEnvs(); });
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-real-session-")));
  const sessionFile = join(rootPath, "session.jsonl");
  const id = "8f2156c7-53c7-42c6-a299-fd419f027715";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const header = { type: "session", version: 3, id, timestamp, cwd: rootPath };
  const saved = { type: "custom", customType: "rspi-task", id: "00112233", parentId: null, timestamp, data: { taskId: "test", status: "done" } };
  await writeFile(sessionFile, [header, saved].map(row => JSON.stringify(row)).join("\n") + "\n");
  const extensionDir = join(rootPath, "agent/extensions");
  await mkdir(extensionDir, { recursive: true });
  await copyFile(new URL("./__fixtures__/approval.ts", import.meta.url), join(extensionDir, "approval.ts"));
  const piCli = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const pool = new SessionPool({ cliPath: piCli, agentDir: join(rootPath, "agent") });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  const s = await pool.open({ id, rootPath, sessionFile });
  const initial = await s.getEntries();
  expect(initial.entries).toContainEqual(saved);
  expect(initial.entries).toContainEqual(expect.objectContaining({ customType: "fixture-loaded" }));
  const frames: WsServerMessage[] = [];
  await s.subscribe(undefined, m => frames.push(m));
  const prompt = s.dispatch({ type: "prompt", text: "/fixture-approval" });
  const dialog = () => frames.filter(m => m.type === "ui_request").find(m => m.request.method === "confirm");
  await expect.poll(dialog).toBeDefined();
  await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: dialog()!.request.id, confirmed: true } });
  await prompt;
  expect((await s.getEntries()).entries).toContainEqual(expect.objectContaining({ customType: "fixture-answered", data: { confirmed: true } }));
  await expect(s.dispatch({ type: "set_model", provider: "missing", modelId: "missing" })).rejects.toThrow(/Model not found/);
});

it("clears only the real Pi dialog cancelled by the extension and then reclaims the idle session", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  cleanups.push(async () => { vi.unstubAllEnvs(); });
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-cancel-dialog-")));
  const agentDir = join(rootPath, "agent");
  const extensionDir = join(agentDir, "extensions");
  await mkdir(extensionDir, { recursive: true });
  await copyFile(new URL("./__fixtures__/approval.ts", import.meta.url), join(extensionDir, "approval.ts"));
  const piCli = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const pool = new SessionPool({ cliPath: piCli, agentDir, idleTtlMs: 400 });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  const s = await pool.open({ id: "cancel-dialog", rootPath, sessionFile: join(rootPath, "session.jsonl") });
  const frames: WsServerMessage[] = [];
  await s.subscribe(undefined, m => frames.push(m));
  const prompt = s.dispatch({ type: "prompt", text: "/fixture-cancel-dialog" });
  void prompt.catch(() => {});
  try {
    const dialogs = () => frames.flatMap(m =>
      m.type === "ui_request" && m.request.method === "confirm" ? [m.request] : []);
    await expect.poll(dialogs).toHaveLength(2);
    const [cancelled, kept] = dialogs();
    expect([cancelled.title, kept.title]).toEqual(["Cancel me", "Keep me"]);
    await expect.poll(() => frames).toContainEqual({ type: "ui_resolved", id: cancelled.id });
    const reconnect: WsServerMessage[] = [];
    await s.subscribe(undefined, m => reconnect.push(m));
    expect(reconnect.filter(m => m.type === "ui_request")).toEqual([{ type: "ui_request", request: kept }]);
    await expect(s.dispatch({ type: "ui_response", response: {
      type: "extension_ui_response", id: cancelled.id, confirmed: true,
    } })).rejects.toMatchObject({ status: 409 });
    await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: kept.id, confirmed: true } });
    await prompt;
    await expect.poll(() => s.state.status).toBe("reclaimed");
  } finally {
    await pool.shutdown();
    await prompt.catch(() => {});
  }
});

it("kills all children synchronously during process exit and rejects future opens", async () => {
  const { pool, target } = await setup();
  const session = await pool.open(target);
  await session.dispatch({ type: "prompt", text: "hang" });
  pool.terminateChildren();
  await expect(pool.open(target)).rejects.toMatchObject({ status: 503 });
  await expect.poll(() => session.state.status).toBe("reclaimed");
});

it("keeps a session while a live RSPi task continues after the agent has settled", async () => {
  const { pool, target } = await setup({ idleTtlMs: 90 });
  const s = await pool.open(target);
  await s.dispatch({ type: "prompt", text: "task:a:running" });
  await s.dispatch({ type: "prompt", text: "task:b:running" });
  await s.dispatch({ type: "prompt", text: "task:b:cancelled" });
  await delay(150);
  expect(s.state.status).toBe("running");
  await s.dispatch({ type: "prompt", text: "task:a:done" });
  await expect.poll(() => s.state.status).toBe("reclaimed");
});

it("rejects an RPC process that exits before opening its session file", async () => {
  const { pool, target } = await setup();
  await expect(pool.open({ ...target, sessionFile: join(target.rootPath, "invalid.jsonl") })).rejects.toMatchObject({ status: 502 });
  const recovered = await pool.open(target);
  expect(pool.peek(target.id)).toBe(recovered);
});


it("preserves a partial run on overflow and emits a concurrently persisted entry once", async () => {
  const { pool, target, rootPath } = await setup({ bufferSize: 3 });
  const s = await pool.open({ ...target, sessionFile: join(rootPath, "late.jsonl") });
  await s.dispatch({ type: "prompt", text: "saved" });
  await s.dispatch({ type: "prompt", text: "stream" });
  const frames: WsServerMessage[] = [];
  const replay = s.subscribe(0, m => frames.push(m));
  await expect.poll(() => readFile(join(rootPath, "reads.log"), "utf8")).toContain("get_entries");
  await s.dispatch({ type: "prompt", text: "arrived during recovery" });
  await replay;
  const history = frames.find(m => m.type === "history");
  expect(history?.entries.map(e => e.id)).toEqual(["1", "2"]);
  const events = frames.filter(m => m.type === "event");
  expect(events.map(m => m.payload.type)).toEqual(["agent_start", "message_update", "agent_settled"]);
  expect(events[0].seq).toBe(history!.seq + 1);
  expect(events[1].seq).toBe(events[0].seq + 1);
  expect(events[2].seq).toBeGreaterThan(events[1].seq);
});

it("delivers the startup dialog to a reconnect before history can be read", async () => {
  const { pool, target, rootPath } = await setup();
  const s = await pool.open({ ...target, sessionFile: join(rootPath, "dialog.jsonl") });
  const frames: WsServerMessage[] = [];
  const replay = s.subscribe(0, m => frames.push(m));
  void replay.catch(() => {});
  await expect.poll(() => frames.find(m => m.type === "ui_request")?.request.id).toBe("startup");
  await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: "startup", confirmed: true } });
  await replay;
  expect(frames.filter(m => m.type === "ui_request")).toHaveLength(1);
  expect(frames).toContainEqual({ type: "ui_resolved", id: "startup" });
  expect(frames.find(m => m.type === "history")).toBeDefined();
});

it("reclaims after startup finishes when its approval was cancelled before the RPC handshake", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-startup-reclaim-")));
  const agentDir = join(rootPath, "agent");
  const pool = new SessionPool({ cliPath: fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent"))), agentDir });
  cleanups.push(async () => {
    vi.unstubAllEnvs();
    await pool.shutdown();
    await rm(rootPath, { recursive: true, force: true });
  });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions/startup.ts"), `
    import { existsSync } from "node:fs";
    import { join } from "node:path";
    export default (pi) => pi.on("session_start", async (_, ctx) => {
      const controller = new AbortController();
      const timer = setInterval(() => {
        if (existsSync(join(ctx.cwd, "finish-startup"))) controller.abort();
      }, 10);
      try { await ctx.ui.confirm("Startup?", "Continue startup", { signal: controller.signal }); }
      finally { clearInterval(timer); }
    });
  `);
  const live = await pool.open({ id: "boot", rootPath, sessionFile: join(rootPath, "session.jsonl") });
  expect(live.state.pendingUiCount).toBe(1);
  live.reclaimWhenIdle(true);
  expect(live.state.status).toBe("idle");
  await writeFile(join(rootPath, "finish-startup"), "");
  await expect.poll(() => live.state.status).toBe("reclaimed");
});

it.each(["close", "shutdown"] as const)("cancels a blocked startup handshake on %s", async action => {
  const { pool, target, rootPath } = await setup();
  const opened = pool.open({ ...target, sessionFile: join(rootPath, "slow.jsonl") });
  const settled = Promise.allSettled([opened]);
  await expect.poll(() => readFile(join(rootPath, "waiting"), "utf8")).toBe("ready");
  await (action === "close" ? pool.close(target.id) : pool.shutdown());
  expect((await settled)[0].status).toBe("rejected");
  expect(pool.peek(target.id)).toBeUndefined();
}, 2500);

it("rejects a second target with the same id during startup or while active", async () => {
  const { pool, target, rootPath } = await setup();
  const pending = pool.open(target);
  await expect(pool.open({ ...target, sessionFile: join(rootPath, "other.jsonl") }).then(() => true)).rejects.toMatchObject({ status: 409 });
  await pending;
  await expect(pool.open({ ...target, rootPath: join(rootPath, "other") }).then(() => true)).rejects.toMatchObject({ status: 409 });
});


it("expires only the Pi dialog with an explicit timeout without sending an answer", async () => {
  const { pool, target, rootPath } = await setup({ idleTtlMs: 80 });
  const s = await pool.open(target);
  const frames: WsServerMessage[] = [];
  await s.subscribe(undefined, m => frames.push(m));
  await s.dispatch({ type: "prompt", text: "timed-dialogs" });
  await delay(160);
  expect(frames).toContainEqual({ type: "ui_resolved", id: "short" });
  await expect(readFile(join(rootPath, "answers.log"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(s.state.status).not.toBe("reclaimed");
  const reconnect: WsServerMessage[] = [];
  await s.subscribe(undefined, m => reconnect.push(m));
  expect(reconnect.filter(m => m.type === "ui_request").map(m => m.request.id)).toEqual(["long"]);
});

it("reports a real Pi session_start hook blocked before stdin binding and reclaims its process", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  cleanups.push(async () => { vi.unstubAllEnvs(); });
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-blocked-start-")));
  const agentDir = join(rootPath, "agent");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "extensions", "blocked.ts"), `
    export default function(pi) {
      pi.on("session_start", async (_event, ctx) => {
        const timer = setInterval(() => {}, 1000);
        try { await ctx.ui.confirm("Startup?", "Continue startup"); }
        finally { clearInterval(timer); }
      });
    }
  `);
  const piCli = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const pool = new SessionPool({ cliPath: piCli, agentDir });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  const s = await pool.open({ id: "boot", rootPath, sessionFile: join(rootPath, "startup.jsonl") });
  const frames: WsServerMessage[] = [];
  const recovery = Promise.allSettled([s.subscribe(0, m => frames.push(m))]);
  const id = frames.find(m => m.type === "ui_request")!.request.id;
  // 仅推进父进程已知的 RPC 30 秒响应期限；子进程运行的是未经替换的 Pi。
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const response = s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id, confirmed: true } });
    const outcome = Promise.allSettled([response]);
    await delay(25);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await outcome)[0]).toMatchObject({ status: "rejected", reason: { status: 502 } });
  } finally { vi.useRealTimers(); }
  await recovery;
  expect(frames.filter(m => m.type === "ui_resolved")).toEqual([]);
  expect(frames).toContainEqual(expect.objectContaining({ type: "command_error", message: expect.stringContaining("session_start") }));
  await expect.poll(() => s.state.status).toBe("reclaimed");
});


it("keeps the active process when another file reuses its session ID", async () => {
  const { pool, target, rootPath } = await setup();
  const session = await pool.open(target);
  expect(pool.peek(target.id, target)).toBe(session);
  const alternate = { ...target, sessionFile: join(rootPath, "different.jsonl") };
  expect(() => pool.peek(target.id, alternate)).toThrow();
  await expect(pool.close(target.id, alternate)).rejects.toMatchObject({ status: 409 });
  expect(pool.peek(target.id, target)).toBe(session);
});

it("rejects outstanding reads when a stubborn process requires SIGKILL", async () => {
  const { pool, target, rootPath } = await setup();
  const s = await pool.open({ ...target, sessionFile: join(rootPath, "stubborn.jsonl") });
  let outcome = "waiting";
  const reading = s.getEntries().then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });
  await expect.poll(() => readFile(join(rootPath, "reads.log"), "utf8")).toContain("get_entries");
  await pool.close(target.id);
  await expect.poll(() => outcome).toBe("rejected");
  await reading;
}, 3500);

it("starts the child with the server's Node installation when PATH omits node", async () => {
  const { pool, target } = await setup();
  vi.stubEnv("PATH", target.rootPath);
  try {
    const s = await pool.open(target);
    expect((await s.getEntries()).entries).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

it("tracks pendingUiCount in session_state across enqueue, resolve, timeout and close", async () => {
  const { pool, target } = await setup();
  const s = await pool.open(target);
  expect(s.state.pendingUiCount).toBe(0);
  const states: Array<Extract<WsServerMessage, { type: "session_state" }>["state"]> = [];
  await s.subscribe(undefined, (frame) => {
    if (frame.type === "session_state") states.push(frame.state);
  });
  await s.dispatch({ type: "prompt", text: "dialogs" });
  expect(s.state.pendingUiCount).toBe(4);
  expect(states.at(-1)?.pendingUiCount).toBe(4);
  await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: "select", value: "A" } });
  expect(s.state.pendingUiCount).toBe(3);
  expect(states.at(-1)?.pendingUiCount).toBe(3);
  await s.dispatch({ type: "prompt", text: "timed-dialogs" });
  expect(s.state.pendingUiCount).toBe(5);
  await expect.poll(() => s.state.pendingUiCount).toBe(4);
  await pool.close(target.id);
  expect(s.state).toMatchObject({ status: "reclaimed", pendingUiCount: 0 });
  expect(states.at(-1)).toMatchObject({ status: "reclaimed", pendingUiCount: 0 });
});

it("forwards thinking level, permission mode, file-only prompts and idle reclaim", async () => {
  const { pool, target } = await setup();
  const s = await pool.open(target);
  expect(s.state.permissionMode).toBe("default");

  await s.dispatch({ type: "set_thinking_level", level: "high" });
  await expect.poll(() => s.state).toMatchObject({
    thinkingLevel: "high",
    availableThinkingLevels: ["off", "low", "medium", "high"],
  });

  await s.dispatch({ type: "set_permission_mode", mode: "yolo" });
  expect(s.state.permissionMode).toBe("yolo");

  await s.dispatch({ type: "prompt", text: "", files: ["inputs/scene.tif"] });
  const { entries } = await s.getEntries();
  expect(entries.at(-1)).toMatchObject({
    data: { message: expect.stringContaining('"inputs/scene.tif"') },
  });

  pool.reclaimIdleSessions();
  await expect.poll(() => s.state.status).toBe("reclaimed");
});

it("applies the requested thinking level after switching models", async () => {
  const { pool, target } = await setup();
  const session = await pool.open(target);
  await session.dispatch({ type: "set_model", provider: "p", modelId: "new-model", thinkingLevel: "high" });
  await expect.poll(() => session.state).toMatchObject({
    model: { provider: "p", modelId: "new-model" },
    thinkingLevel: "high",
  });
});

it("auto-renames an unnamed new session once on the first real user message", async () => {
  const generateTitle = vi.fn(async (req: import("./auto-title.js").AutoTitleRequest) => {
    expect(req.userText).toContain("鄱阳湖");
    return "「鄱阳湖洪水提取。」";
  });
  const { pool, target } = await setup({ generateTitle });
  const s = await pool.open(target);
  const renamed: Array<string | undefined> = [];
  await s.subscribe(undefined, (frame) => {
    if (frame.type === "event" && frame.payload.type === "session_info_changed") {
      renamed.push(frame.payload.name);
    }
  });

  // 内部 handled 指令（如 /yolo）不应触发或消耗首条消息自动重命名机会
  await s.dispatch({ type: "set_permission_mode", mode: "yolo" });
  expect(generateTitle).not.toHaveBeenCalled();

  // 首条真实用户消息触发一次模型生成标题，并广播 session_info_changed
  await s.dispatch({ type: "prompt", text: "帮我分析鄱阳湖 2024 年洪水范围", files: ["inputs/poyang.tif"] });
  await expect.poll(() => renamed).toEqual(["鄱阳湖洪水提取"]);
  expect(generateTitle).toHaveBeenCalledTimes(1);

  // 第二条消息不再重复调用自动重命名
  await s.dispatch({ type: "prompt", text: "再统计一下受灾农田面积" });
  await delay(60);
  expect(generateTitle).toHaveBeenCalledTimes(1);
});

it("skips auto-rename for already named or non-empty sessions and respects concurrent manual rename", async () => {
  const generateTitle = vi.fn(async () => "自动标题");
  const { pool, target } = await setup({ generateTitle });
  await writeFile(
    target.sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: target.rootPath }),
      JSON.stringify({ type: "session_info", id: "n1", parentId: null, timestamp: "2026-01-01T00:00:01Z", name: "手动标题" }),
    ].join("\n") + "\n",
  );
  const namedSession = await pool.open(target);
  await namedSession.dispatch({ type: "prompt", text: "首条消息" });
  await delay(60);
  expect(generateTitle).not.toHaveBeenCalled();
  await pool.close(target.id);

  // 若已有历史用户消息，也不再自动重命名
  await writeFile(
    target.sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: target.rootPath }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "旧消息" } }),
    ].join("\n") + "\n",
  );
  const nonEmpty = await pool.open(target);
  await nonEmpty.dispatch({ type: "prompt", text: "后续消息" });
  await delay(60);
  expect(generateTitle).not.toHaveBeenCalled();
  await pool.close(target.id);

  // 自动生成进行中若用户手动改名，则中止自动重命名，不覆盖用户名称
  let finishTitle!: (value: string | null) => void;
  let aborted = false;
  const slowGenerate = vi.fn(
    (req: import("./auto-title.js").AutoTitleRequest) =>
      new Promise<string | null>((resolve) => {
        req.signal?.addEventListener("abort", () => {
          aborted = true;
          resolve(null);
        });
        finishTitle = resolve;
      }),
  );
  const { pool: pool2, target: target2 } = await setup({ generateTitle: slowGenerate });
  const fresh = await pool2.open(target2);
  const renamed: Array<string | undefined> = [];
  await fresh.subscribe(undefined, (frame) => {
    if (frame.type === "event" && frame.payload.type === "session_info_changed") {
      renamed.push(frame.payload.name);
    }
  });
  await fresh.dispatch({ type: "prompt", text: "帮我做变化检测" });
  await expect.poll(() => slowGenerate).toHaveBeenCalledTimes(1);
  await fresh.setSessionName("我的自定义名称");
  finishTitle("迟到的自动标题");
  await delay(60);
  expect(aborted).toBe(true);
  expect(renamed).toEqual(["我的自定义名称"]);
});

it("enables read-only planning and sends the task prompt when message starts with /plan <prompt>", async () => {
  const generateTitle = vi.fn(async () => "遥感分析方案");
  const { pool, target } = await setup({ generateTitle });
  const live = await pool.open(target);
  const prompts: string[] = [];
  await live.subscribe(undefined, (frame) => {
    if (
      frame.type === "event" &&
      frame.payload.type === "entry_appended" &&
      frame.payload.entry.type === "custom" &&
      frame.payload.entry.customType === "echo"
    ) {
      const data = frame.payload.entry.data as { message?: string };
      if (typeof data.message === "string") prompts.push(data.message);
    }
  });
  await live.dispatch({
    type: "prompt",
    text: "/plan 请结合当前项目数据，帮我制定一份遥感分析方案。",
  });
  await expect.poll(() => prompts).toEqual([
    "/plan on",
    "请结合当前项目数据，帮我制定一份遥感分析方案。",
  ]);
  await expect.poll(() => generateTitle).toHaveBeenCalledWith(
    expect.objectContaining({ userText: "请结合当前项目数据，帮我制定一份遥感分析方案。" }),
  );
});

it("tracks overlapping ui.editor and ui.confirm cancellations via dialog-lifecycle and clears pendingUiCount", async () => {
  // 1. 直接单测 dialogLifecycle 对并发/嵌套 ui.editor(signal/timeout/pre-aborted) 的 UUID 状态帧配对
  const handlers: Record<string, (event: unknown, ctx: { mode: string; ui: ExtensionUIContext }) => void> = {};
  const fakePi = { on: (name: string, fn: (event: unknown, ctx: { mode: string; ui: ExtensionUIContext }) => void) => { handlers[name] = fn; } } as unknown as ExtensionAPI;
  dialogLifecycle(fakePi);

  const statusEvents: Array<{ key: string; value: string | undefined }> = [];
  let resolveEditor1!: (val: string | undefined) => void;
  let resolveConfirm!: (val: boolean) => void;
  const ui = {
    setStatus: (key: string, value?: string) => statusEvents.push({ key, value }),
    select: vi.fn(),
    confirm: vi.fn(() => new Promise<boolean>(r => { resolveConfirm = r; })),
    input: vi.fn(),
    editor: vi.fn(() => new Promise<string | undefined>(r => { resolveEditor1 = r; })),
  } as unknown as ExtensionUIContext;
  handlers.session_start({}, { mode: "rpc", ui });

  const cEditor = new AbortController();
  const cConfirm = new AbortController();
  const editorWithSignal = ui.editor as (title: string, prefill?: string, options?: { signal?: AbortSignal; timeout?: number }) => Promise<string | undefined>;

  // 预中止信号直接短路返回 undefined，不触发 opening 状态帧
  await expect(editorWithSignal("跳过", "prefill", { signal: AbortSignal.abort() })).resolves.toBeUndefined();
  expect(statusEvents).toHaveLength(0);

  // 并发打开 editor(signal) + editor(timeout) + confirm(signal)
  const pEd1 = editorWithSignal("编辑1", "a", { signal: cEditor.signal });
  const pEd2 = editorWithSignal("编辑2", "b", { timeout: 25 });
  const pConf = ui.confirm("确认", "msg", { signal: cConfirm.signal });

  const openings = statusEvents.filter(e => e.key === dialogOpening).map(e => e.value);
  expect(openings).toHaveLength(3);
  expect(new Set(openings).size).toBe(3);

  cEditor.abort();
  await expect(pEd1).resolves.toBeUndefined();
  await expect(pEd2).resolves.toBeUndefined(); // timeout 竞态返回 undefined
  resolveConfirm(true);
  await expect(pConf).resolves.toBe(true);
  resolveEditor1("unused");

  const finished = statusEvents.filter(e => e.key === dialogFinished).map(e => e.value);
  expect(new Set(finished)).toEqual(new Set(openings));

  // 2. 真实 Pi RPC 会话测试 ui.editor 与 ui.confirm 重叠取消后 pendingUiCount 归零并按 TTL 回收
  vi.stubEnv("PI_OFFLINE", "1");
  cleanups.push(async () => { vi.unstubAllEnvs(); });
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-editor-lifecycle-")));
  const agentDir = join(rootPath, "agent");
  const extensionDir = join(agentDir, "extensions");
  await mkdir(extensionDir, { recursive: true });
  await writeFile(join(extensionDir, "editor-cancel.ts"), `
    export default function (pi) {
      pi.registerCommand("fixture-editor-cancel", {
        description: "Test concurrent editor + confirm cancellation",
        handler: async (_args, ctx) => {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 120);
          try {
            const [edited, confirmed] = await Promise.all([
              ctx.ui.editor("Edit me", "draft", { signal: ac.signal }),
              ctx.ui.confirm("Keep me", "Confirm remaining", { signal: new AbortController().signal }),
            ]);
            pi.appendEntry("fixture-editor-result", { edited: edited ?? null, confirmed });
          } finally {
            clearTimeout(timer);
          }
        },
      });
    }
  `);
  const piCli = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const pool = new SessionPool({ cliPath: piCli, agentDir, idleTtlMs: 300 });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  const s = await pool.open({ id: "editor-cancel", rootPath, sessionFile: join(rootPath, "session.jsonl") });
  const frames: WsServerMessage[] = [];
  await s.subscribe(undefined, m => frames.push(m));
  const prompt = s.dispatch({ type: "prompt", text: "/fixture-editor-cancel" });
  void prompt.catch(() => {});
  try {
    const dialogReqs = () => frames.flatMap(m => m.type === "ui_request" && ["editor", "confirm"].includes(m.request.method) ? [m.request] : []);
    await expect.poll(dialogReqs).toHaveLength(2);
    const editorReq = dialogReqs().find(r => r.method === "editor")!;
    const confirmReq = dialogReqs().find(r => r.method === "confirm")!;
    expect(s.state.pendingUiCount).toBe(2);

    // editor 被 signal 取消后立即 ui_resolved 且 pendingUiCount 降为 1
    await expect.poll(() => frames).toContainEqual({ type: "ui_resolved", id: editorReq.id });
    expect(s.state.pendingUiCount).toBe(1);

    // 回答剩余 confirm 后 pendingUiCount 归 0，且会话空闲后能正常 reclaimed
    await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: confirmReq.id, confirmed: true } });
    await prompt;
    expect(s.state.pendingUiCount).toBe(0);
    await expect.poll(() => s.state.status).toBe("reclaimed");
  } finally {
    await pool.shutdown();
    await prompt.catch(() => {});
  }
});

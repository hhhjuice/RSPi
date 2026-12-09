import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { WsServerMessage } from "@rspi/protocol";
import { afterEach, expect, it, vi } from "vitest";
import dialogLifecycle, { dialogFinished, dialogOpening } from "./dialog-lifecycle.js";
import { SessionPool, type SessionPoolOptions } from "./pool.js";

const STUB_CLI = fileURLToPath(new URL("./__fixtures__/rpc.mjs", import.meta.url));
const PI_CLI = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.unstubAllEnvs(); });

async function setup(opts: Partial<SessionPoolOptions> = {}) {
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-session-")));
  const target = { rootPath, sessionFile: join(rootPath, "session.jsonl"), id: "s" };
  const pool = new SessionPool({ cliPath: STUB_CLI, agentDir: rootPath, maxSessions: 1, standby: false, ...opts });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  return { pool, target, rootPath };
}

async function setupRealPi(extName?: string, extSrc?: string, opts: Partial<SessionPoolOptions> = {}) {
  vi.stubEnv("PI_OFFLINE", "1");
  const rootPath = await realpath(await mkdtemp(join(tmpdir(), "rspi-real-")));
  const agentDir = join(rootPath, "agent"), extDir = join(agentDir, "extensions");
  await mkdir(extDir, { recursive: true });
  if (extName === "approval") await copyFile(new URL("./__fixtures__/approval.ts", import.meta.url), join(extDir, "approval.ts"));
  else if (extName && extSrc) await writeFile(join(extDir, extName), extSrc);
  const pool = new SessionPool({ cliPath: PI_CLI, agentDir, standby: false, ...opts });
  cleanups.push(async () => { await pool.shutdown(); await rm(rootPath, { recursive: true, force: true }); });
  return { pool, rootPath, agentDir };
}

it("shares startup, evicts idle LRU slots, enforces capacity when busy, and recovers after close/exit", async () => {
  const { pool, target, rootPath } = await setup();
  const a = pool.open(target), b = pool.open(target);
  await expect(pool.open({ ...target, id: "other" })).rejects.toMatchObject({ status: 503 });
  const [session, copy] = await Promise.all([a, b]); expect(session).toBe(copy);
  expect((await readFile(join(rootPath, "start.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l))).toEqual([{
    args: ["--mode", "rpc", "--extension", fileURLToPath(new URL("./dialog-lifecycle.ts", import.meta.url)), "--session", target.sessionFile],
    cwd: rootPath, agent: rootPath,
  }]);
  // Idle slot is LRU-evicted instead of throwing false 503
  const second = await pool.open({ ...target, id: "other", sessionFile: join(rootPath, "s2.jsonl") });
  expect(session.state.status).toBe("reclaimed"); expect(pool.peek("other")).toBe(second);
  // Busy slot rejects with 503
  await second.dispatch({ type: "prompt", text: "hang" });
  await expect(pool.open(target)).rejects.toMatchObject({ status: 503 });
  await Promise.all([pool.close("other"), pool.close("other")]);
  const fresh = await pool.open(target);
  await expect(fresh.dispatch({ type: "prompt", text: "exit" })).rejects.toThrow();
  await expect.poll(() => fresh.state.status).toBe("reclaimed");
  expect(await pool.open(target)).not.toBe(fresh);
});

it("pre-warms a standby Pi RPC process and adopts it via switch_session with clean shutdown", async () => {
  const { pool, rootPath } = await setupRealPi(undefined, undefined, { standby: true, idleTtlMs: 5000 });
  const sf = join(rootPath, "standby-session.jsonl");
  const id = "8f2156c7-53c7-42c6-a299-fd419f027716", ts = "2026-01-01T00:00:00.000Z";
  await writeFile(sf, [
    { type: "session", version: 3, id, timestamp: ts, cwd: rootPath },
    { type: "custom", customType: "rspi-task", id: "aa11bb22", parentId: null, timestamp: ts, data: { taskId: "t1", status: "done" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  pool.warmStandby(rootPath);
  await delay(120);
  const t0 = performance.now();
  const live = await pool.open({ id, rootPath, sessionFile: sf });
  expect(performance.now() - t0).toBeLessThan(1500);
  expect((await live.getEntries()).entries).toContainEqual(expect.objectContaining({ id: "aa11bb22" }));
  await pool.shutdown();
  expect(live.state.status).toBe("reclaimed");
}, 15_000);

it("kills detached process-group grandchildren without ESRCH and rejects stubborn SIGKILL reads", async () => {
  if (process.platform !== "win32") {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-pgroup-")));
    const fakeCli = join(dir, "spawn-child.mjs"), pidFile = join(dir, "grandchild.pid");
    await writeFile(fakeCli, `
      import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; import { createInterface } from "node:readline";
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      createInterface({ input: process.stdin }).on("line", (l) => {
        const c = JSON.parse(l);
        if (c.type === "get_state") console.log(JSON.stringify({ id: c.id, type: "response", command: "get_state", success: true, data: {} }));
        else if (c.type === "get_session_stats") console.log(JSON.stringify({ id: c.id, type: "response", command: "get_session_stats", success: true, data: { tokens: { total: 0 }, cost: 0 } }));
      });
    `);
    const pool = new SessionPool({ cliPath: fakeCli, agentDir: dir, maxSessions: 1, standby: false });
    cleanups.push(async () => { await pool.shutdown(); await rm(dir, { recursive: true, force: true }); });
    await pool.open({ id: "pg", rootPath: dir, sessionFile: join(dir, "s.jsonl") });
    const gcPid = Number(await readFile(pidFile, "utf8"));
    expect(gcPid).toBeGreaterThan(0);
    await pool.close("pg");
    await expect.poll(() => { try { process.kill(gcPid, 0); return true; } catch { return false; } }).toBe(false);
  }
  const { pool, target, rootPath } = await setup();
  const s = await pool.open({ ...target, sessionFile: join(rootPath, "stubborn.jsonl") });
  let outcome = "waiting"; const reading = s.getEntries().then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });
  await expect.poll(() => readFile(join(rootPath, "reads.log"), "utf8")).toContain("get_entries");
  await pool.close(target.id);
  await expect.poll(() => outcome).toBe("rejected"); await reading;
}, 5_000);

it("serializes prompt/model commands, keeps dialogs pending offline, tracks pendingUiCount, and honors timeouts", async () => {
  const { pool, target, rootPath } = await setup({ idleTtlMs: 100 });
  const s = await pool.open(target);
  const images = [{ type: "image" as const, mimeType: "image/png", data: "AA==" }];
  // Concurrent /plan + set_model serialize strictly without interleaving
  const p1 = s.dispatch({ type: "prompt", text: "/plan 规划方案" });
  const p2 = s.dispatch({ type: "set_model", provider: "p", modelId: "new-model", thinkingLevel: "high" });
  await Promise.all([p1, p2]);
  await s.dispatch({ type: "prompt", text: "look", files: ["inputs/scene.tif"], images, mode: "steer" });
  await s.dispatch({ type: "prompt", text: "", files: ["inputs/only.tif"] });
  const { entries } = await s.getEntries();
  const msgs = entries.map((e) => (e as { data?: { message?: string } }).data?.message);
  expect(msgs.slice(0, 3)).toEqual(["/plan on", "规划方案", 'look\n"inputs/scene.tif"']);
  expect(msgs[3]).toContain('"inputs/only.tif"');
  await expect.poll(() => s.state).toMatchObject({ status: "idle", model: { provider: "p", modelId: "new-model" }, thinkingLevel: "high", availableThinkingLevels: ["off", "low", "medium", "high"], usage: { tokens: { total: 3 }, cost: 0.01 } });

  await s.dispatch({ type: "set_permission_mode", mode: "yolo" }); expect(s.state.permissionMode).toBe("yolo");
  await s.dispatch({ type: "prompt", text: "dialogs" });
  await delay(150); expect(s.state.status).not.toBe("reclaimed"); expect(s.state.pendingUiCount).toBe(4);
  const states: Array<Extract<WsServerMessage, { type: "session_state" }>["state"]> = [], frames: WsServerMessage[] = [];
  await s.subscribe(undefined, (f) => { frames.push(f); if (f.type === "session_state") states.push(f.state); });
  expect(frames.flatMap((m) => (m.type === "ui_request" ? [m.request.method] : []))).toEqual(["select", "confirm", "input", "editor"]);
  await expect(s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: "select", value: "B" } })).rejects.toMatchObject({ status: 400 });
  const okReply = { type: "ui_response" as const, response: { type: "extension_ui_response" as const, id: "select", value: "A" } };
  expect((await Promise.allSettled([s.dispatch(okReply), s.dispatch(okReply)])).some((r) => r.status === "fulfilled")).toBe(true);
  expect(s.state.pendingUiCount).toBe(3);

  await s.dispatch({ type: "prompt", text: "timed-dialogs" });
  expect(s.state.pendingUiCount).toBe(5);
  await expect.poll(() => s.state.pendingUiCount).toBe(4);
  expect(frames).toContainEqual({ type: "ui_resolved", id: "short" });
  for (const id of ["confirm", "input", "editor", "long"]) await s.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id, cancelled: true } });
  await expect.poll(async () => (await readFile(join(rootPath, "answers.log"), "utf8")).trim().split("\n").length).toBe(5);
  await expect.poll(() => s.state.status).toBe("reclaimed");
  expect(states.at(-1)).toMatchObject({ status: "reclaimed", pendingUiCount: 0 });
});

it("handles FastRing wire replayed:true, history overflow, partial run, startup dialog, and cursor/disconnect recovery", async () => {
  const { pool, target, rootPath } = await setup({ bufferSize: 3 });
  const s = await pool.open(target), messages: WsServerMessage[] = [];
  const stop = await s.subscribe(undefined, (m) => messages.push(m));
  await s.dispatch({ type: "prompt", text: "first" });
  const first = messages.filter((m) => m.type === "event");
  expect(first.map((m) => m.payload.type)).toEqual(["entry_appended", "agent_settled"]);
  stop();
  await s.dispatch({ type: "prompt", text: "second" });
  const replay: WsServerMessage[] = [], rawReplays: string[] = [];
  const detach = await s.subscribe(first[1].seq, (m, raw) => { replay.push(m); if (raw) rawReplays.push(raw); });
  expect(replay.filter((m) => m.type === "event").every((m) => m.replayed)).toBe(true);
  expect(rawReplays.every((r) => JSON.parse(r).replayed === true)).toBe(true);
  expect(replay.filter((m) => m.type === "event").map((m) => m.seq)).toEqual([first[1].seq + 1, first[1].seq + 2]);
  detach();

  await s.dispatch({ type: "prompt", text: "third" });
  replay.length = 0;
  const sub = s.subscribe(first[1].seq, (m) => replay.push(m), "1");
  await expect.poll(() => readFile(join(rootPath, "reads.log"), "utf8"), { interval: 2 }).toContain('"since":"1"');
  await s.dispatch({ type: "prompt", text: "fourth" }); await sub;
  expect(replay.find((m) => m.type === "history")).toMatchObject({ entries: [{ id: "2" }, { id: "3" }], leafId: "3" });
  expect(replay.filter((m) => m.type === "event").map((m) => m.seq)).toEqual([first[1].seq + 5, first[1].seq + 6]);

  // Unknown high seq, disconnected replay, and invalid cursor
  const f2: WsServerMessage[] = [];
  await s.subscribe(Number.MAX_SAFE_INTEGER, (m) => f2.push(m));
  expect(f2.find((m) => m.type === "history")).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ id: "1" })]) });
  const f3: WsServerMessage[] = [], ac = new AbortController(), rp = s.subscribe(0, (m) => f3.push(m), undefined, ac.signal);
  ac.abort(); await rp; expect(f3).toEqual([]);
  await s.subscribe(0, (m) => f3.push(m), "unknown"); expect(f3.find((m) => m.type === "history")).toBeDefined();
  await pool.close(target.id);

  // Partial run on overflow & startup dialog before history
  const sLate = await pool.open({ ...target, sessionFile: join(rootPath, "late.jsonl") });
  await sLate.dispatch({ type: "prompt", text: "saved" }); await sLate.dispatch({ type: "prompt", text: "stream" });
  const fLate: WsServerMessage[] = [], rLate = sLate.subscribe(0, (m) => fLate.push(m));
  await expect.poll(() => readFile(join(rootPath, "reads.log"), "utf8")).toContain("get_entries");
  await sLate.dispatch({ type: "prompt", text: "arrived during recovery" }); await rLate;
  expect(fLate.find((m) => m.type === "history")?.entries.map((e) => e.id)).toEqual(["1", "2"]);
  expect(fLate.filter((m) => m.type === "event").map((m) => m.payload.type)).toEqual(["agent_start", "message_update", "agent_settled"]);
  await pool.close(target.id);

  const sDlg = await pool.open({ ...target, sessionFile: join(rootPath, "dialog.jsonl") });
  const fDlg: WsServerMessage[] = [], rDlg = sDlg.subscribe(0, (m) => fDlg.push(m)); void rDlg.catch(() => {});
  await expect.poll(() => fDlg.find((m) => m.type === "ui_request")?.request.id).toBe("startup");
  await sDlg.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: "startup", confirmed: true } });
  await rDlg; expect(fDlg).toContainEqual({ type: "ui_resolved", id: "startup" }); expect(fDlg.find((m) => m.type === "history")).toBeDefined();
});

it("handles compaction, running/task keepalive, lifecycle guards, PATH without node, and terminateChildren", async () => {
  const { pool, target, rootPath } = await setup({ idleTtlMs: 90 });
  expect(pool.peek(target.id)).toBeUndefined();
  const s0 = pool.open(target), c0 = pool.closeProject(target.rootPath);
  expect(pool.peek(target.id)).toBeUndefined(); await Promise.allSettled([s0, c0]);

  await expect(pool.open({ ...target, sessionFile: join(rootPath, "invalid.jsonl") })).rejects.toMatchObject({ status: 502 });
  const slow = pool.open({ ...target, sessionFile: join(rootPath, "slow.jsonl") }), settledSlow = Promise.allSettled([slow]);
  await expect.poll(() => readFile(join(rootPath, "waiting"), "utf8")).toBe("ready");
  await pool.close(target.id); expect((await settledSlow)[0].status).toBe("rejected");

  vi.stubEnv("PATH", rootPath);
  const s = await pool.open(target);
  vi.unstubAllEnvs();
  expect(() => pool.peek(target.id, { ...target, sessionFile: join(rootPath, "other.jsonl") })).toThrow();
  await expect(pool.close(target.id, { ...target, sessionFile: join(rootPath, "other.jsonl") })).rejects.toMatchObject({ status: 409 });

  const frames: WsServerMessage[] = []; await s.subscribe(undefined, (m) => frames.push(m));
  const c1 = s.dispatch({ type: "compact", customInstructions: "wait for abort" }); void c1.catch(() => {});
  await expect.poll(() => frames.some((m) => m.type === "event" && m.payload.type === "compaction_start")).toBe(true);
  await expect(s.dispatch({ type: "compact" })).rejects.toMatchObject({ status: 409 });
  await s.dispatch({ type: "abort" }); await c1;
  await s.dispatch({ type: "compact" }); expect(s.state.status).toBe("idle");

  await s.dispatch({ type: "prompt", text: "hang" }); await delay(130); expect(s.state.status).toBe("running");
  await s.dispatch({ type: "abort" });
  await s.dispatch({ type: "prompt", text: "task:a:running" }); await s.dispatch({ type: "prompt", text: "task:b:running" }); await s.dispatch({ type: "prompt", text: "task:b:cancelled" });
  await delay(130); expect(s.state.status).toBe("running");
  await s.dispatch({ type: "prompt", text: "task:a:done" });
  await expect.poll(() => s.state.status).toBe("reclaimed");

  // Reopen blocked by abort during close, then terminateChildren
  const s2 = await pool.open(target), cl = pool.close(target.id), ac = new AbortController(), op = pool.open(target, ac.signal);
  ac.abort(new Error("project removed")); await expect(op).rejects.toThrow("project removed"); await cl;
  const s3 = await pool.open(target); await s3.dispatch({ type: "prompt", text: "hang" });
  pool.terminateChildren();
  await expect(pool.open(target)).rejects.toMatchObject({ status: 503 });
  await expect.poll(() => s3.state.status).toBe("reclaimed");
});

it("manages auto-title eligibility, /plan <prompt> title, and concurrent manual rename abort", async () => {
  const gen = vi.fn(async (req: import("./auto-title.js").AutoTitleRequest) => { expect(req.userText).toContain("鄱阳湖"); return "「鄱阳湖洪水提取。」"; });
  const { pool, target } = await setup({ generateTitle: gen });
  const s = await pool.open(target), renamed: Array<string | undefined> = [];
  await s.subscribe(undefined, (f) => { if (f.type === "event" && f.payload.type === "session_info_changed") renamed.push(f.payload.name); });
  await s.dispatch({ type: "set_permission_mode", mode: "yolo" }); expect(gen).not.toHaveBeenCalled();
  await s.dispatch({ type: "prompt", text: "帮我分析鄱阳湖洪水", files: ["inputs/poyang.tif"] });
  await expect.poll(() => renamed).toEqual(["鄱阳湖洪水提取"]);
  await s.dispatch({ type: "prompt", text: "第二条" }); await delay(40); expect(gen).toHaveBeenCalledTimes(1);
  await pool.close(target.id);

  // Skip already named & already non-empty
  const gen2 = vi.fn(async () => "自动");
  const { pool: p2, target: t2 } = await setup({ generateTitle: gen2 });
  await writeFile(t2.sessionFile, [JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: t2.rootPath }), JSON.stringify({ type: "session_info", id: "n1", parentId: null, timestamp: "2026-01-01T00:00:01Z", name: "手动" })].join("\n") + "\n");
  await (await p2.open(t2)).dispatch({ type: "prompt", text: "hi" }); await delay(40); expect(gen2).not.toHaveBeenCalled(); await p2.close(t2.id);
  await writeFile(t2.sessionFile, [JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00Z", cwd: t2.rootPath }), JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "old" } })].join("\n") + "\n");
  await (await p2.open(t2)).dispatch({ type: "prompt", text: "hi" }); await delay(40); expect(gen2).not.toHaveBeenCalled(); await p2.close(t2.id);

  // Manual rename aborts in-flight auto-title
  let finish!: (v: string | null) => void, aborted = false;
  const slow = vi.fn((r: import("./auto-title.js").AutoTitleRequest) => new Promise<string | null>((res) => { r.signal?.addEventListener("abort", () => { aborted = true; res(null); }); finish = res; }));
  const { pool: p3, target: t3 } = await setup({ generateTitle: slow });
  const s3 = await p3.open(t3), names3: Array<string | undefined> = [];
  await s3.subscribe(undefined, (f) => { if (f.type === "event" && f.payload.type === "session_info_changed") names3.push(f.payload.name); });
  await s3.dispatch({ type: "prompt", text: "/plan 变化检测" });
  await expect.poll(() => slow).toHaveBeenCalledWith(expect.objectContaining({ userText: "变化检测" }));
  await s3.setSessionName("我的名称"); finish("迟到"); await delay(40);
  expect(aborted).toBe(true); expect(names3).toEqual(["我的名称"]);
});

it("handles real Pi resume/approval, extension cancel, startup cancel, blocked session_start 502, and editor/confirm lifecycle", async () => {
  // 1. Unit test dialogLifecycle UUID status pairing
  const handlers: Record<string, (e: unknown, ctx: { mode: string; ui: ExtensionUIContext }) => void> = {};
  dialogLifecycle({ on: (n: string, fn: (e: unknown, ctx: { mode: string; ui: ExtensionUIContext }) => void) => { handlers[n] = fn; } } as unknown as ExtensionAPI);
  const evs: Array<{ k: string; v?: string }> = []; let resEd!: (v: string | undefined) => void, resCf!: (v: boolean) => void;
  const ui = { setStatus: (k: string, v?: string) => evs.push({ k, v }), select: vi.fn(), confirm: vi.fn(() => new Promise<boolean>((r) => { resCf = r; })), input: vi.fn(), editor: vi.fn(() => new Promise<string | undefined>((r) => { resEd = r; })) } as unknown as ExtensionUIContext;
  handlers.session_start({}, { mode: "rpc", ui });
  const ed = ui.editor as (t: string, p?: string, o?: { signal?: AbortSignal; timeout?: number }) => Promise<string | undefined>;
  await expect(ed("skip", "p", { signal: AbortSignal.abort() })).resolves.toBeUndefined(); expect(evs).toHaveLength(0);
  const cE = new AbortController(), pE1 = ed("e1", "a", { signal: cE.signal }), pE2 = ed("e2", "b", { timeout: 25 }), pC = ui.confirm("c", "m", { signal: new AbortController().signal });
  const opens = evs.filter((e) => e.k === dialogOpening).map((e) => e.v); expect(new Set(opens).size).toBe(3);
  cE.abort(); expect(await pE1).toBeUndefined(); expect(await pE2).toBeUndefined(); resCf(true); expect(await pC).toBe(true); resEd("x");
  expect(new Set(evs.filter((e) => e.k === dialogFinished).map((e) => e.v))).toEqual(new Set(opens));

  // 2. Real Pi resume, approval, cancel-dialog, and editor+confirm cancel
  const { pool: p1, rootPath: r1 } = await setupRealPi("approval", undefined, { idleTtlMs: 350 });
  await writeFile(join(r1, "agent/extensions/editor-cancel.ts"), `
    export default (pi) => pi.registerCommand("fixture-editor-cancel", { description: "e", handler: async (_a, ctx) => {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 120);
      try { const [edited, confirmed] = await Promise.all([ctx.ui.editor("Edit me", "d", { signal: ac.signal }), ctx.ui.confirm("Keep", "m", { signal: new AbortController().signal })]); pi.appendEntry("fixture-ed", { edited: edited ?? null, confirmed }); }
      finally { clearTimeout(t); }
    }});
  `);
  const sf = join(r1, "session.jsonl"), id = "8f2156c7-53c7-42c6-a299-fd419f027715", ts = "2026-01-01T00:00:00.000Z";
  const saved = { type: "custom", customType: "rspi-task", id: "00112233", parentId: null, timestamp: ts, data: { taskId: "test", status: "done" } };
  await writeFile(sf, [{ type: "session", version: 3, id, timestamp: ts, cwd: r1 }, saved].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const s1 = await p1.open({ id, rootPath: r1, sessionFile: sf }), f1: WsServerMessage[] = [];
  expect((await s1.getEntries()).entries).toEqual(expect.arrayContaining([saved, expect.objectContaining({ customType: "fixture-loaded" })]));
  await s1.subscribe(undefined, (m) => f1.push(m));
  const pr1 = s1.dispatch({ type: "prompt", text: "/fixture-approval" });
  const cf1 = () => f1.filter((m) => m.type === "ui_request").find((m) => m.request.method === "confirm");
  await expect.poll(cf1).toBeDefined();
  await s1.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: cf1()!.request.id, confirmed: true } });
  await pr1;
  expect((await s1.getEntries()).entries).toContainEqual(expect.objectContaining({ customType: "fixture-answered", data: { confirmed: true } }));
  await expect(s1.dispatch({ type: "set_model", provider: "missing", modelId: "missing" })).rejects.toThrow(/Model not found/);

  const pr2 = s1.dispatch({ type: "prompt", text: "/fixture-cancel-dialog" }); void pr2.catch(() => {});
  const cfs = () => f1.flatMap((m) => (m.type === "ui_request" && m.request.method === "confirm" ? [m.request] : []));
  await expect.poll(() => cfs().length).toBeGreaterThanOrEqual(3);
  const [cancelled, kept] = cfs().slice(-2);
  await expect.poll(() => f1).toContainEqual({ type: "ui_resolved", id: cancelled.id });
  await expect(s1.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: cancelled.id, confirmed: true } })).rejects.toMatchObject({ status: 409 });
  await s1.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: kept.id, confirmed: true } });
  await pr2;

  const pr3 = s1.dispatch({ type: "prompt", text: "/fixture-editor-cancel" }); void pr3.catch(() => {});
  const edReqs = () => f1.flatMap((m) => (m.type === "ui_request" && ["editor", "confirm"].includes(m.request.method) ? [m.request] : []));
  await expect.poll(() => edReqs().some((r) => r.method === "editor")).toBe(true);
  const edR = edReqs().findLast((r) => r.method === "editor")!, cfR = edReqs().findLast((r) => r.method === "confirm")!;
  await expect.poll(() => f1).toContainEqual({ type: "ui_resolved", id: edR.id });
  await s1.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: cfR.id, confirmed: true } });
  await pr3; await expect.poll(() => s1.state.status).toBe("reclaimed");

  // 3. Startup cancelled before handshake reclaims; blocked session_start times out with 502
  const { pool: p2, rootPath: r2 } = await setupRealPi("startup.ts", `
    import { existsSync } from "node:fs"; import { join } from "node:path";
    export default (pi) => pi.on("session_start", async (_, ctx) => {
      const ac = new AbortController(), t = setInterval(() => { if (existsSync(join(ctx.cwd, "go"))) ac.abort(); }, 10);
      try { await ctx.ui.confirm("Start?", "Go", { signal: ac.signal }); } finally { clearInterval(t); }
    });
  `);
  const s2 = await p2.open({ id: "boot", rootPath: r2, sessionFile: join(r2, "s.jsonl") });
  expect(s2.state.pendingUiCount).toBe(1); s2.reclaimWhenIdle(true);
  await writeFile(join(r2, "go"), ""); await expect.poll(() => s2.state.status).toBe("reclaimed");

  const { pool: p3, rootPath: r3 } = await setupRealPi("blocked.ts", `
    export default (pi) => pi.on("session_start", async (_, ctx) => { const t = setInterval(() => {}, 1000); try { await ctx.ui.confirm("Start?", "Block"); } finally { clearInterval(t); } });
  `);
  const s3 = await p3.open({ id: "blk", rootPath: r3, sessionFile: join(r3, "s.jsonl") }), f3: WsServerMessage[] = [];
  const rec = Promise.allSettled([s3.subscribe(0, (m) => f3.push(m))]);
  const dlgId = f3.find((m) => m.type === "ui_request")!.request.id;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const out = Promise.allSettled([s3.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id: dlgId, confirmed: true } })]);
    await delay(25); await vi.advanceTimersByTimeAsync(31_000);
    expect((await out)[0]).toMatchObject({ status: "rejected", reason: { status: 502 } });
  } finally { vi.useRealTimers(); }
  await rec;
  expect(f3).toContainEqual(expect.objectContaining({ type: "command_error", message: expect.stringContaining("session_start") }));
  await expect.poll(() => s3.state.status).toBe("reclaimed");
}, 25_000);

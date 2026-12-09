import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project, SessionSummary, WsServerMessage } from "@rspi/protocol";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { Catalog } from "./routes/catalog.js";

const RPC_STUB = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
const PI_CLI = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
let dir: string;
const pools: Array<{ shutdown(): Promise<void> }> = [];
const makeApp = (opts: Parameters<typeof createApp>[0]) => { const r = createApp(opts); pools.push(r.pool); return r; };
const jReq = (app: ReturnType<typeof createApp>["app"], p: string, method = "GET", body?: unknown) =>
  app.request(p, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-app-"))); });
afterEach(async () => { while (pools.length) await pools.pop()!.shutdown(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

async function regProj(app: ReturnType<typeof createApp>["app"], rootPath: string, withConfig = true) {
  await mkdir(join(rootPath, ".pi"), { recursive: true });
  if (withConfig) await writeFile(join(rootPath, ".pi/rspi.json"), '{"language":"en"}');
  const res = await jReq(app, "/api/projects", "POST", { rootPath }); expect(res.status).toBe(201);
  return (await res.json()) as Project;
}
async function openSess(app: ReturnType<typeof createApp>["app"], p: Project) {
  const s = await (await jReq(app, `/api/projects/${p.id}/sessions`, "POST")).json() as SessionSummary;
  expect((await jReq(app, `/api/sessions/${s.id}`, "POST")).status).toBe(200);
  return s;
}

test("token/Cookie/Host/Origin 安全策略、静态页回退、dataRoots 与 EPSG 查询", async () => {
  expect(() => createApp({ host: "0.0.0.0", token: "" })).toThrow(/token/i);
  const { app: authApp } = makeApp({ host: "0.0.0.0", token: "secret", agentDir: dir });
  expect((await authApp.request("/api/projects")).status).toBe(401);
  expect((await authApp.request("/api/projects", { headers: { Authorization: "Bearer secret" } })).status).toBe(200);
  const first = await authApp.request("/?token=secret&tab=map");
  expect(first.status).toBe(303); expect(first.headers.get("location")).toBe("/?tab=map");
  const sc = first.headers.get("set-cookie")!; expect(sc).toContain("HttpOnly"); expect(sc).toContain("SameSite=Strict"); expect(sc).not.toContain("secret");
  expect((await authApp.request("/api/projects", { headers: { cookie: sc.split(";")[0] } })).status).toBe(200);

  const dist = join(dir, "dist"); await mkdir(dist); await writeFile(join(dist, "index.html"), "<main>RSPi</main>");
  const { app: spa } = makeApp({ agentDir: dir, webDist: dist });
  expect(await (await spa.request("/")).text()).toContain("RSPi");
  expect(await (await spa.request("/chat/s1", { headers: { accept: "text/html" } })).text()).toContain("RSPi");
  expect((await spa.request("/api/typo", { headers: { accept: "text/html" } })).status).toBe(404);
  expect((await spa.request("http://untrusted.example/api/projects")).status).toBe(403);
  expect((await spa.request("/api/projects", { headers: { origin: "https://elsewhere.example" } })).status).toBe(403);

  const agentDir = join(dir, "agent"), cwd = join(dir, "startup"), rootPath = join(dir, "work");
  const [cfg, spec, oth] = [join(agentDir, "satellite"), join(cwd, "imagery"), join(dir, "other")];
  await Promise.all([cfg, spec, oth, join(cwd, ".pi"), rootPath].map((p) => mkdir(p, { recursive: true })));
  await writeFile(join(agentDir, "rspi.json"), JSON.stringify({ web: { dataRoots: ["satellite"] } }));
  await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ web: { dataRoots: [oth] } }));
  for (const r of [cfg, spec, oth]) await writeFile(join(r, "sample.tif"), "pixels");
  const { app: drApp } = makeApp({ agentDir, cwd });
  const proj = await (await jReq(drApp, "/api/projects", "POST", { rootPath })).json() as Project;
  const fUrl = (r: string) => `/api/files/${proj.id}/${encodeURIComponent(join(r, "sample.tif"))}`;
  expect(await (await drApp.request(fUrl(cfg))).text()).toBe("pixels");
  expect((await drApp.request(fUrl(oth))).status).toBe(403);
  const { app: ov } = makeApp({ agentDir, cwd, dataRoots: ["imagery"] });
  expect(await (await ov.request(fUrl(spec))).text()).toBe("pixels");
  expect((await ov.request(fUrl(cfg))).status).toBe(403);

  for (const [code, projName] of [[4490, "longlat"], [4547, "tmerc"]] as const) {
    expect(await (await spa.request(`/api/crs/${code}`)).json()).toMatchObject({ crs: `EPSG:${code}`, definition: expect.stringContaining(`+proj=${projName}`) });
  }
  for (const [code, st] of [["invalid", 400], ["999999", 404], ["27700", 422], ["4807", 422]] as const) expect((await spa.request(`/api/crs/${code}`)).status).toBe(st);
});

test("HTTP 建项目/会话、pendingUiCount、needsTrust、PATCH 重命名/归档只读与永久删除", async () => {
  const { app, pool } = makeApp({ agentDir: join(dir, "agent"), cliPath: RPC_STUB });
  const rootPath = join(dir, "work"); await mkdir(join(rootPath, ".pi"), { recursive: true });
  await writeFile(join(rootPath, ".pi/mcp.json"), JSON.stringify({ mcpServers: {} }));

  const first = await (await jReq(app, "/api/projects", "POST", { rootPath, name: "Initial" })).json() as Project;
  expect(first).toMatchObject({ name: "Initial", trusted: false, needsTrust: true });
  expect(await (await jReq(app, "/api/projects", "POST", { rootPath, name: "Renamed" })).json()).toMatchObject({ id: first.id, name: "Renamed", needsTrust: true });
  expect(await (await jReq(app, `/api/projects/${first.id}/trust`, "PUT", { trusted: true })).json()).toMatchObject({ trusted: true, needsTrust: false });

  const s = await (await jReq(app, `/api/projects/${first.id}/sessions`, "POST")).json() as SessionSummary;
  expect(await (await app.request(`/api/sessions/${s.id}/entries`)).json()).toEqual({ entries: [], leafId: null });
  expect(await (await app.request(`/api/sessions/${s.id}/commands`)).json()).toEqual({ commands: [] });
  expect((await jReq(app, `/api/sessions/${s.id}`, "POST")).status).toBe(200);
  expect(((await (await app.request(`/api/sessions/${s.id}/commands`)).json()) as { commands: Array<{ name: string }> }).commands.map((c) => c.name)).toEqual(["plan"]);

  await pool.peek(s.id)!.dispatch({ type: "prompt", text: "dialogs" });
  expect(await (await app.request(`/api/projects/${first.id}/sessions`)).json()).toContainEqual(expect.objectContaining({ id: s.id, state: expect.objectContaining({ pendingUiCount: 4 }) }));
  expect((await (await jReq(app, `/api/sessions/${s.id}`, "PATCH", { name: "已重命名对话" })).json() as SessionSummary).name).toBe("已重命名对话");

  expect((await (await jReq(app, `/api/sessions/${s.id}`, "PATCH", { archived: true })).json() as SessionSummary).archived).toBe(true);
  expect(pool.peek(s.id)).toBeUndefined();
  expect((await jReq(app, `/api/sessions/${s.id}`, "POST")).status).toBe(409);
  expect((await app.request(`/ws/sessions/${s.id}`, { headers: { upgrade: "websocket" } })).status).toBe(409);
  expect((await jReq(app, `/api/sessions/${s.id}`, "PATCH", { name: "非法" })).status).toBe(409);
  expect((await jReq(app, `/api/sessions/${s.id}`, "PATCH", { name: "非法", archived: false })).status).toBe(409);
  expect((await app.request(`/api/sessions/${s.id}/entries`)).status).toBe(200);

  expect((await (await jReq(app, `/api/sessions/${s.id}`, "PATCH", { archived: false })).json() as SessionSummary).archived).toBeUndefined();
  expect((await jReq(app, `/api/sessions/${s.id}`, "POST")).status).toBe(200);
  expect((await app.request(`/api/sessions/${s.id}`, { method: "DELETE" })).status).toBe(204);
  expect(await (await app.request(`/api/projects/${first.id}/sessions`)).json()).toHaveLength(1);
  expect((await app.request(`/api/sessions/${s.id}?permanent=true`, { method: "DELETE" })).status).toBe(204);
  expect(await (await app.request(`/api/projects/${first.id}/sessions`)).json()).toEqual([]);
  expect((await app.request(`/api/projects/${first.id}`, { method: "DELETE" })).status).toBe(204);
  expect(await (await app.request("/api/projects")).json()).toEqual([]);
});

test.each(["REST", "WebSocket"] as const)("注销项目后拒绝已找到旧会话的 %s 打开请求", async (transport) => {
  const { app, pool } = makeApp({ agentDir: join(dir, "agent"), cliPath: RPC_STUB });
  const proj = await regProj(app, join(dir, "work"), false);
  const s = await (await jReq(app, `/api/projects/${proj.id}/sessions`, "POST")).json() as SessionSummary;
  let found!: () => void, resume!: () => void;
  const targetFound = new Promise<void>((r) => { found = r; }), resumeLookup = new Promise<void>((r) => { resume = r; });
  const orig = Catalog.prototype.session;
  const lookup = vi.spyOn(Catalog.prototype, "session").mockImplementation(async function (this: Catalog, ...a) { const t = await orig.apply(this, a); found(); await resumeLookup; return t; });
  const openSpy = vi.spyOn(pool, "open");
  const opening = transport === "REST" ? jReq(app, `/api/sessions/${s.id}`, "POST") : app.request(`/ws/sessions/${s.id}`, { headers: { Upgrade: "websocket" } });
  try {
    await targetFound;
    expect((await app.request(`/api/projects/${proj.id}`, { method: "DELETE" })).status).toBe(204);
    resume(); expect((await opening).status).toBe(404); expect(openSpy).not.toHaveBeenCalled();
  } finally { resume(); await opening; lookup.mockRestore(); openSpy.mockRestore(); }
});

test("旧版 Pi 会话迁移一次后，REST 条目 ID 可供后续请求与 RPC 续读", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const rootPath = join(dir, "old-project"); await mkdir(join(rootPath, ".pi/sessions"), { recursive: true });
  await writeFile(join(rootPath, ".pi/sessions/old.jsonl"), [
    { type: "session", id: "old", cwd: rootPath, timestamp: "2024-01-01T00:00:00.000Z" },
    { type: "custom", customType: "rspi-report", timestamp: "2024-01-01T00:00:00.000Z", data: { summary: "已完成" } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const { app, pool } = makeApp({ agentDir: join(dir, "agent"), cliPath: PI_CLI });
  await jReq(app, "/api/projects", "POST", { rootPath });
  const h = await (await app.request("/api/sessions/old/entries")).json() as { entries: { id: string }[] };
  const cursor = h.entries[0].id;
  const tail = await (await app.request(`/api/sessions/old/entries?since=${cursor}`)).json() as { entries: { id: string }[] };
  expect(tail.entries.map((e) => e.id)).not.toContain(cursor);
  await pool.close("old");
  expect(await (await app.request(`/api/sessions/old/entries?since=${cursor}`)).json()).toEqual(tail);
});

test.each([["ask", false, "default"], ["always", true, "default"], ["never", false, "default"], ["never", true, "inherited"], ["always", false, "malformed"]] as const)(
  "RPC 与 Web 对仅包含 rspi.json 的项目使用相同信任决定 (%s, %s, %s)",
  async (policy, trusted, decision) => {
    vi.stubEnv("PI_OFFLINE", "1");
    const agentDir = join(dir, "agent"); await mkdir(join(agentDir, "extensions"), { recursive: true });
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: policy }));
    await writeFile(join(agentDir, "extensions/trust.ts"), `export default (pi) => pi.on("session_start", (_, ctx) => { pi.appendEntry("fixture-trust", ctx.isProjectTrusted()); });`);
    const { app, pool } = makeApp({ agentDir });
    const parentRoot = join(dir, "parent");
    if (decision === "inherited") { const par = await regProj(app, parentRoot); expect((await jReq(app, `/api/projects/${par.id}/trust`, "PUT", { trusted: true })).status).toBe(200); }
    const trustFile = join(agentDir, "trust.json");
    if (decision === "malformed") await writeFile(trustFile, "{");
    const proj = await regProj(app, join(parentRoot, "project"));
    expect(proj).toMatchObject({ trusted, needsTrust: !trusted });
    const s = await openSess(app, proj);
    const observed = async () => (await pool.peek(s.id)!.getEntries()).entries.filter((e) => e.type === "custom" && e.customType === "fixture-trust").at(-1);
    expect(await observed()).toMatchObject({ data: trusted });
    if (decision === "inherited") {
      const before = await readFile(trustFile, "utf8");
      await writeFile(join(proj.rootPath, ".pi/mcp.json"), '{"mcpServers":{"worker":{"command":"unused","enabled":false}}}');
      expect(await (await app.request(`/api/settings/mcp?projectId=${proj.id}`)).json()).toMatchObject({ servers: [{ name: "worker", enabled: false }] });
      expect(await readFile(trustFile, "utf8")).toBe(before);
    }
    if (decision === "malformed") await rm(trustFile);
    expect((await jReq(app, `/api/projects/${proj.id}/trust`, "PUT", { trusted: !trusted })).status).toBe(200);
    await expect.poll(() => pool.peek(s.id)).toBeUndefined();
    expect((await jReq(app, `/api/sessions/${s.id}`, "POST")).status).toBe(200);
    expect(await observed()).toMatchObject({ data: !trusted });
  },
);

test("信任变更回收、父项目撤销继承信任、以及归档取消进行中的打开请求", async () => {
  const { app, pool } = makeApp({ agentDir: join(dir, "agent"), cliPath: RPC_STUB });
  // 1. 授予信任在空闲后才回收旧 RPC
  const p1 = await regProj(app, join(dir, "p1")), s1 = await openSess(app, p1), l1 = pool.peek(s1.id)!;
  await l1.dispatch({ type: "prompt", text: "hang" }); await l1.dispatch({ type: "prompt", text: "dialogs" });
  expect((await jReq(app, `/api/projects/${p1.id}/trust`, "PUT", { trusted: true })).status).toBe(200);
  expect(l1.state).toMatchObject({ status: "running", pendingUiCount: 4 });
  await l1.dispatch({ type: "abort" }); expect(pool.peek(s1.id)).toBe(l1);
  for (const id of ["select", "confirm", "input", "editor"]) await l1.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id, cancelled: true } });
  await expect.poll(() => pool.peek(s1.id)).toBeUndefined();
  expect((await jReq(app, `/api/sessions/${s1.id}`, "POST")).status).toBe(200);
  expect((await readFile(join(p1.rootPath, "start.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l).args)).toEqual([expect.arrayContaining(["--no-approve"]), expect.arrayContaining(["--approve"])]);

  // 2. 父项目撤销信任先广播再回收继承会话，保留显式信任子项目
  const parent = await regProj(app, join(dir, "parent"));
  await jReq(app, `/api/projects/${parent.id}/trust`, "PUT", { trusted: true });
  const child = await regProj(app, join(parent.rootPath, "inherited")), explicit = await regProj(app, join(parent.rootPath, "explicit"));
  await jReq(app, `/api/projects/${explicit.id}/trust`, "PUT", { trusted: true });
  const cs = await openSess(app, child), es = await openSess(app, explicit);
  const cl = pool.peek(cs.id)!, el = pool.peek(es.id)!, frames: WsServerMessage[] = [];
  await cl.subscribe(undefined, (f) => frames.push(f)); await cl.dispatch({ type: "prompt", text: "hang" });
  expect((await jReq(app, `/api/projects/${parent.id}/trust`, "PUT", { trusted: false })).status).toBe(200);
  expect(pool.peek(cs.id)).toBeUndefined(); expect(pool.peek(es.id)).toBe(el);
  await expect(cl.dispatch({ type: "prompt", text: "late" })).rejects.toMatchObject({ status: 410 });
  expect(frames.slice(-2)).toMatchObject([{ type: "project_change", change: { customType: "rspi-settings", data: { section: "project-trust" } } }, { type: "session_state", state: { status: "reclaimed" } }]);

  // 3. 归档取消等待旧进程关闭的 REST/WS 打开请求
  let releaseStop!: () => void; const allowStop = new Promise<void>((r) => { releaseStop = r; });
  const stop = el.stop.bind(el); vi.spyOn(el, "stop").mockImplementation(async () => { await allowStop; await stop(); });
  const closing = pool.close(es.id), openSpy = vi.spyOn(pool, "open");
  const rest = jReq(app, `/api/sessions/${es.id}`, "POST"), ws = app.request(`/ws/sessions/${es.id}`, { headers: { upgrade: "websocket" } });
  await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));
  const closeSpy = vi.spyOn(pool, "close");
  const archiving = jReq(app, `/api/sessions/${es.id}`, "PATCH", { archived: true });
  await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));
  releaseStop();
  const [arch, opened, upg] = await Promise.all([archiving, rest, ws, closing]);
  expect([arch.status, opened.status, upg.status]).toEqual([200, 409, 409]); expect(pool.peek(es.id)).toBeUndefined();
});

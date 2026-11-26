import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project, SessionSummary } from "@rspi/protocol";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { Catalog } from "./routes/catalog.js";

let dir: string;
beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), "rspi-app-"))); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("非默认监听地址要求 token，Bearer 和首次 URL 授权可访问同一 API", async () => {
  expect(() => createApp({ host: "0.0.0.0", token: "" })).toThrow(/token/i);
  const { app } = createApp({ host: "0.0.0.0", token: "secret", agentDir: dir });
  expect((await app.request("/api/projects")).status).toBe(401);
  expect((await app.request("/api/projects", { headers: { Authorization: "Bearer secret" } })).status).toBe(200);
  const first = await app.request("/?token=secret&tab=map");
  expect(first.status).toBe(303);
  expect(first.headers.get("location")).toBe("/?tab=map");
  const cookie = first.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  expect(cookie).not.toContain("secret");
  expect((await app.request("/api/projects", { headers: { cookie: cookie.split(";")[0] } })).status).toBe(200);
});

test("限制跨站调用和非回环 Host，生产前端回退仅匹配页面", async () => {
  const dist = join(dir, "dist");
  await mkdir(dist);
  await writeFile(join(dist, "index.html"), "<main>RSPi</main>");
  const { app } = createApp({ agentDir: dir, webDist: dist });
  expect(await (await app.request("/")).text()).toContain("RSPi");
  expect(await (await app.request("/chat/s1", { headers: { accept: "text/html" } })).text()).toContain("RSPi");
  expect((await app.request("/api/typo", { headers: { accept: "text/html" } })).status).toBe(404);
  expect((await app.request("http://untrusted.example/api/projects")).status).toBe(403);
  expect((await app.request("/api/projects", { headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
});

test("使用全局配置的数据根目录，且显式启动参数可替换它", async () => {
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "startup");
  const rootPath = join(dir, "work");
  const configured = join(agentDir, "satellite");
  const specified = join(cwd, "imagery");
  const other = join(dir, "other");
  await Promise.all([configured, specified, other, join(cwd, ".pi"), rootPath]
    .map(path => mkdir(path, { recursive: true })));
  await writeFile(join(agentDir, "rspi.json"), JSON.stringify({ web: { dataRoots: ["satellite"] } }));
  await writeFile(join(cwd, ".pi/rspi.json"), JSON.stringify({ web: { dataRoots: [other] } }));
  for (const root of [configured, specified, other]) await writeFile(join(root, "sample.tif"), "pixels");

  const { app } = createApp({ agentDir, cwd });
  const project = await (await app.request("/api/projects", {
    method: "POST", body: JSON.stringify({ rootPath }),
  })).json() as Project;
  const fileUrl = (root: string) => `/api/files/${project.id}/${encodeURIComponent(join(root, "sample.tif"))}`;
  const allowed = await app.request(fileUrl(configured));
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toBe("pixels");
  expect((await app.request(fileUrl(other))).status).toBe(403);

  const { app: overridden } = createApp({ agentDir, cwd, dataRoots: ["imagery"] });
  expect(await (await overridden.request(fileUrl(specified))).text()).toBe("pixels");
  expect((await overridden.request(fileUrl(configured))).status).toBe(403);
});

test("下发可离线注册的 EPSG 定义，并区分非法编号与缺网格", async () => {
  const { app } = createApp({ agentDir: dir });
  for (const [code, projection] of [[4490, "longlat"], [4547, "tmerc"]] as const) {
    const response = await app.request(`/api/crs/${code}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      crs: `EPSG:${code}`, definition: expect.stringContaining(`+proj=${projection}`),
    });
  }
  expect((await app.request("/api/crs/invalid")).status).toBe(400);
  expect((await app.request("/api/crs/999999")).status).toBe(404);
  expect((await app.request("/api/crs/27700")).status).toBe(422);
  expect((await app.request("/api/crs/4807")).status).toBe(422);
});

test("从 HTTP 建项目和会话，列出冷历史，注销保留 JSONL", async () => {
  const { app } = createApp({ agentDir: join(dir, "agent") });
  const rootPath = join(dir, "work");
  await mkdir(rootPath);
  const create = await app.request("/api/projects", { method: "POST", body: JSON.stringify({ rootPath }) });
  expect(create.status).toBe(201);
  const project = await create.json() as Project;
  const sessions = "/api/projects/" + project.id + "/sessions";
  const session = await (await app.request(sessions, { method: "POST" })).json() as SessionSummary;
  expect(await (await app.request(sessions)).json()).toEqual([expect.objectContaining({ id: session.id })]);
  expect(await (await app.request("/api/sessions/" + session.id + "/entries")).json()).toEqual({ entries: [], leafId: null });
  expect((await app.request("/api/sessions/" + session.id, { method: "DELETE" })).status).toBe(204);
  expect(await (await app.request(sessions)).json()).toHaveLength(1);
  expect((await app.request("/api/projects/" + project.id, { method: "DELETE" })).status).toBe(204);
  expect(await (await app.request("/api/projects")).json()).toEqual([]);
});

test.each(["REST", "WebSocket"] as const)("注销项目后拒绝已找到旧会话的 %s 打开请求", async transport => {
  const rootPath = join(dir, "work");
  await mkdir(rootPath);
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  const project = await (await app.request("/api/projects", {
    method: "POST", body: JSON.stringify({ rootPath }),
  })).json() as Project;
  const session = await (await app.request(`/api/projects/${project.id}/sessions`, { method: "POST" })).json() as SessionSummary;
  let found!: () => void;
  let resume!: () => void;
  const targetFound = new Promise<void>(resolve => { found = resolve; });
  const resumeLookup = new Promise<void>(resolve => { resume = resolve; });
  const findSession = Catalog.prototype.session;
  const lookup = vi.spyOn(Catalog.prototype, "session").mockImplementation(async function (this: Catalog, ...args) {
    const target = await findSession.apply(this, args);
    found();
    await resumeLookup;
    return target;
  });
  const open = vi.spyOn(pool, "open");
  const opening = transport === "REST"
    ? app.request(`/api/sessions/${session.id}`, { method: "POST" })
    : app.request(`/ws/sessions/${session.id}`, { headers: { Upgrade: "websocket" } });
  try {
    await targetFound;
    expect((await app.request(`/api/projects/${project.id}`, { method: "DELETE" })).status).toBe(204);
    resume();
    expect((await opening).status).toBe(404);
    expect(open).not.toHaveBeenCalled();
  } finally {
    resume();
    await opening;
    lookup.mockRestore();
    open.mockRestore();
    await pool.shutdown();
  }
});

test("旧版 Pi 会话迁移一次后，REST 的条目 ID 可供后续请求和 RPC 续读", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const rootPath = join(dir, "old-project");
  await mkdir(join(rootPath, ".pi/sessions"), { recursive: true });
  const legacy = join(rootPath, ".pi/sessions/old.jsonl");
  const timestamp = "2024-01-01T00:00:00.000Z";
  await writeFile(legacy, [
    { type: "session", id: "old", cwd: rootPath, timestamp },
    { type: "custom", customType: "rspi-report", timestamp, data: { summary: "已完成" } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const cliPath = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  try {
    await app.request("/api/projects", { method: "POST", body: JSON.stringify({ rootPath }) });
    const path = "/api/sessions/old/entries";
    const history = await (await app.request(path)).json() as { entries: { id: string }[] };
    const cursor = history.entries[0].id;
    expect(typeof cursor).toBe("string");
    const next = await app.request(path + "?since=" + cursor);
    expect(next.status).toBe(200);
    const tail = await next.json() as { entries: { id: string }[] };
    expect(tail.entries.map(entry => entry.id)).not.toContain(cursor);
    await pool.close("old");
    expect(await (await app.request(path + "?since=" + cursor)).json()).toEqual(tail);
  } finally {
    await pool.shutdown();
    vi.unstubAllEnvs();
  }
});

test("会话列表在审批挂起时暴露 state.pendingUiCount", async () => {
  const rootPath = join(dir, "work");
  await mkdir(rootPath);
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  try {
    const project = await (await app.request("/api/projects", {
      method: "POST", body: JSON.stringify({ rootPath }),
    })).json() as Project;
    const session = await (await app.request(`/api/projects/${project.id}/sessions`, { method: "POST" })).json() as SessionSummary;
    await app.request(`/api/sessions/${session.id}`, { method: "POST" });
    const live = pool.peek(session.id)!;
    await live.dispatch({ type: "prompt", text: "dialogs" });
    const listed = await (await app.request(`/api/projects/${project.id}/sessions`)).json() as Array<{ id: string; state: { pendingUiCount?: number } }>;
    expect(listed).toContainEqual(expect.objectContaining({
      id: session.id,
      state: expect.objectContaining({ pendingUiCount: 4 }),
    }));
  } finally {
    await pool.shutdown();
  }
});

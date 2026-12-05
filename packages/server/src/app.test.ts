import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project, SessionSummary, WsServerMessage } from "@rspi/protocol";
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

test("包含 .pi/mcp.json 的项目暴露 needsTrust，信任后持久化到 trust.json，重登记可更新名称", async () => {
  const rootPath = join(dir, "project-with-mcp");
  await mkdir(join(rootPath, ".pi"), { recursive: true });
  await writeFile(join(rootPath, ".pi/mcp.json"), JSON.stringify({ mcpServers: {} }));
  const agentDir = join(dir, "agent");
  const { app, pool } = createApp({ agentDir });
  try {
    const first = await (await app.request("/api/projects", {
      method: "POST", body: JSON.stringify({ rootPath, name: "Initial" }),
    })).json() as Project;
    expect(first).toMatchObject({ name: "Initial", trusted: false, needsTrust: true });
    const renamed = await (await app.request("/api/projects", {
      method: "POST", body: JSON.stringify({ rootPath, name: "Renamed" }),
    })).json() as Project;
    expect(renamed).toMatchObject({ id: first.id, name: "Renamed", trusted: false, needsTrust: true });
    const trusted = await (await app.request(`/api/projects/${first.id}/trust`, {
      method: "PUT", body: JSON.stringify({ trusted: true }),
    })).json() as Project;
    expect(trusted).toMatchObject({ id: first.id, trusted: true, needsTrust: false });
    const listed = await (await app.request("/api/projects")).json() as Project[];
    expect(listed[0]).toMatchObject({ id: first.id, name: "Renamed", trusted: true, needsTrust: false });
  } finally {
    await pool.shutdown();
  }
});

type TestApp = ReturnType<typeof createApp>["app"];

async function registerTestProject(app: TestApp, rootPath: string): Promise<Project> {
  await mkdir(join(rootPath, ".pi"), { recursive: true });
  await writeFile(join(rootPath, ".pi/rspi.json"), '{"language":"en"}');
  const response = await app.request("/api/projects", { method: "POST", body: JSON.stringify({ rootPath }) });
  expect(response.status).toBe(201);
  return await response.json() as Project;
}

async function openTestSession(app: TestApp, project: Project): Promise<SessionSummary> {
  const newSession = await app.request(`/api/projects/${project.id}/sessions`, { method: "POST" });
  expect(newSession.status).toBe(201);
  const session = await newSession.json() as SessionSummary;
  expect((await app.request(`/api/sessions/${session.id}`, { method: "POST" })).status).toBe(200);
  return session;
}

function setTestTrust(app: TestApp, project: Project, trusted: boolean) {
  return app.request(`/api/projects/${project.id}/trust`, {
    method: "PUT", body: JSON.stringify({ trusted }),
  });
}

test.each([
  ["ask", false, "default"],
  ["always", true, "default"],
  ["never", false, "default"],
  ["never", true, "inherited"],
  ["always", false, "malformed"],
] as const)(
  "RPC 与 Web 对仅包含 rspi.json 的项目使用相同的信任决定 (%s, %s, %s)",
  async (policy, trusted, decision) => {
    vi.stubEnv("PI_OFFLINE", "1");
    const agentDir = join(dir, "agent");
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: policy }));
    await writeFile(join(agentDir, "extensions/trust.ts"), `
      export default (pi) => pi.on("session_start", (_, ctx) => {
        pi.appendEntry("fixture-trust", ctx.isProjectTrusted());
      });
    `);
    const { app, pool } = createApp({ agentDir });
    try {
      const parentRoot = join(dir, "parent");
      if (decision === "inherited") {
        const parent = await registerTestProject(app, parentRoot);
        expect((await setTestTrust(app, parent, true)).status).toBe(200);
      }
      const trustFile = join(agentDir, "trust.json");
      if (decision === "malformed") await writeFile(trustFile, "{");
      const project = await registerTestProject(app, join(parentRoot, "project"));
      expect(project).toMatchObject({ trusted, needsTrust: !trusted });
      const session = await openTestSession(app, project);
      const observed = async () => (await pool.peek(session.id)!.getEntries()).entries
        .filter(entry => entry.type === "custom" && entry.customType === "fixture-trust").at(-1);
      expect(await observed()).toMatchObject({ data: trusted });
      if (decision === "inherited") {
        const before = await readFile(trustFile, "utf8");
        await writeFile(join(project.rootPath, ".pi/mcp.json"), '{"mcpServers":{"worker":{"command":"unused","enabled":false}}}');
        const report = await app.request(`/api/settings/mcp?projectId=${project.id}`);
        expect(report.status).toBe(200);
        expect(await report.json()).toMatchObject({ servers: [{ name: "worker", enabled: false }] });
        expect(await readFile(trustFile, "utf8")).toBe(before);
      }
      if (decision === "malformed") await rm(trustFile);
      expect((await setTestTrust(app, project, !trusted)).status).toBe(200);
      await expect.poll(() => pool.peek(session.id)).toBeUndefined();
      expect((await app.request(`/api/sessions/${session.id}`, { method: "POST" })).status).toBe(200);
      expect(await observed()).toMatchObject({ data: !trusted });
    } finally {
      await pool.shutdown();
      vi.unstubAllEnvs();
    }
  },
);

test("授予信任保留当前任务和审批，直到空闲才回收旧 RPC", async () => {
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  try {
    const project = await registerTestProject(app, join(dir, "project"));
    const session = await openTestSession(app, project);
    const live = pool.peek(session.id)!;
    await live.dispatch({ type: "prompt", text: "hang" });
    await live.dispatch({ type: "prompt", text: "dialogs" });
    expect((await setTestTrust(app, project, true)).status).toBe(200);
    expect(live.state).toMatchObject({ status: "running", pendingUiCount: 4 });
    await live.dispatch({ type: "abort" });
    expect(pool.peek(session.id)).toBe(live);
    for (const id of ["select", "confirm", "input", "editor"]) {
      await live.dispatch({ type: "ui_response", response: { type: "extension_ui_response", id, cancelled: true } });
    }
    await expect.poll(() => pool.peek(session.id)).toBeUndefined();
    expect((await app.request(`/api/sessions/${session.id}`, { method: "POST" })).status).toBe(200);
    const starts = (await readFile(join(project.rootPath, "start.log"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line).args);
    expect(starts).toEqual([expect.arrayContaining(["--no-approve"]), expect.arrayContaining(["--approve"])]);
  } finally {
    await pool.shutdown();
  }
});

test("父项目撤销信任先广播再回收继承信任的会话，并保留显式受信任的子项目", async () => {
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  try {
    const parent = await registerTestProject(app, join(dir, "parent"));
    expect((await setTestTrust(app, parent, true)).status).toBe(200);
    const child = await registerTestProject(app, join(parent.rootPath, "inherited"));
    const explicit = await registerTestProject(app, join(parent.rootPath, "explicit"));
    expect(child.trusted).toBe(true);
    expect((await setTestTrust(app, explicit, true)).status).toBe(200);
    const inheritedSession = await openTestSession(app, child);
    const explicitSession = await openTestSession(app, explicit);
    const inheritedLive = pool.peek(inheritedSession.id)!;
    const explicitLive = pool.peek(explicitSession.id)!;
    const frames: WsServerMessage[] = [];
    await inheritedLive.subscribe(undefined, frame => frames.push(frame));
    await inheritedLive.dispatch({ type: "prompt", text: "hang" });

    expect((await setTestTrust(app, parent, false)).status).toBe(200);
    expect(pool.peek(inheritedSession.id)).toBeUndefined();
    expect(pool.peek(explicitSession.id)).toBe(explicitLive);
    await expect(inheritedLive.dispatch({ type: "prompt", text: "late" })).rejects.toMatchObject({ status: 410 });
    expect(frames.slice(-2)).toMatchObject([
      { type: "project_change", change: { customType: "rspi-settings", data: { section: "project-trust" } } },
      { type: "session_state", state: { status: "reclaimed" } },
    ]);
    expect((await (await app.request("/api/projects")).json() as Project[]).find(project => project.id === child.id))
      .toMatchObject({ trusted: false, needsTrust: true });
    expect((await app.request(`/api/sessions/${inheritedSession.id}`, { method: "POST" })).status).toBe(200);
    const starts = (await readFile(join(child.rootPath, "start.log"), "utf8")).trim().split("\n");
    expect(JSON.parse(starts.at(-1)!).args).toContain("--no-approve");
  } finally {
    await pool.shutdown();
  }
});

test("PATCH 会话重命名/归档、查询命令列表与 permanent=true 永久删除", async () => {
  const rootPath = join(dir, "work");
  await mkdir(rootPath);
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  try {
    const project = await (await app.request("/api/projects", {
      method: "POST", body: JSON.stringify({ rootPath }),
    })).json() as Project;
    const session = await (await app.request(`/api/projects/${project.id}/sessions`, { method: "POST" })).json() as SessionSummary;

    // 冷会话查询命令返回空数组
    expect(await (await app.request(`/api/sessions/${session.id}/commands`)).json()).toEqual({ commands: [] });

    // 打开活跃会话后可查询动态命令并重命名
    expect((await app.request(`/api/sessions/${session.id}`, { method: "POST" })).status).toBe(200);
    const cmdRes = await (await app.request(`/api/sessions/${session.id}/commands`)).json() as { commands: Array<{ name: string }> };
    expect(cmdRes.commands.map(c => c.name)).toEqual(["plan", "todos"]);

    const renamed = await (await app.request(`/api/sessions/${session.id}`, {
      method: "PATCH", body: JSON.stringify({ name: "已重命名对话" }),
    })).json() as SessionSummary;
    expect(renamed.name).toBe("已重命名对话");

    // 归档自动关闭活跃进程并持久化标记；已归档对话拒绝恢复打开与 WS 接入，仅允许只读查看历史
    const archived = await (await app.request(`/api/sessions/${session.id}`, {
      method: "PATCH", body: JSON.stringify({ archived: true }),
    })).json() as SessionSummary;
    expect(archived.archived).toBe(true);
    expect(pool.peek(session.id)).toBeUndefined();

    const blockedOpen = await app.request(`/api/sessions/${session.id}`, { method: "POST" });
    expect(blockedOpen.status).toBe(409);
    const blockedWs = await app.request(`/ws/sessions/${session.id}`, {
      headers: { upgrade: "websocket" },
    });
    expect(blockedWs.status).toBe(409);
    const blockedRename = await app.request(`/api/sessions/${session.id}`, {
      method: "PATCH", body: JSON.stringify({ name: "归档禁止改名" }),
    });
    expect(blockedRename.status).toBe(409);
    const blockedCombined = await app.request(`/api/sessions/${session.id}`, {
      method: "PATCH", body: JSON.stringify({ name: "归档禁止同时改名", archived: false }),
    });
    expect(blockedCombined.status).toBe(409);
    const afterBlocked = await (await app.request(`/api/sessions/${session.id}`)).json() as SessionSummary;
    expect(afterBlocked.archived).toBe(true);
    expect(afterBlocked.name).not.toBe("归档禁止改名");
    expect(afterBlocked.name).not.toBe("归档禁止同时改名");
    expect((await app.request(`/api/sessions/${session.id}/entries`)).status).toBe(200);
    expect(pool.peek(session.id)).toBeUndefined();

    // 取消归档后可重新恢复打开
    const unarchived = await (await app.request(`/api/sessions/${session.id}`, {
      method: "PATCH", body: JSON.stringify({ archived: false }),
    })).json() as SessionSummary;
    expect(unarchived.archived).toBeUndefined();
    expect((await app.request(`/api/sessions/${session.id}`, { method: "POST" })).status).toBe(200);

    // 永久删除移除文件
    expect((await app.request(`/api/sessions/${session.id}?permanent=true`, { method: "DELETE" })).status).toBe(204);
    expect(await (await app.request(`/api/projects/${project.id}/sessions`)).json()).toEqual([]);
  } finally {
    await pool.shutdown();
  }
});

test("归档取消正在等待旧进程关闭的 REST 和 WebSocket 打开请求", async () => {
  const rootPath = join(dir, "work");
  const cliPath = fileURLToPath(new URL("./sessions/__fixtures__/rpc.mjs", import.meta.url));
  const { app, pool } = createApp({ agentDir: join(dir, "agent"), cliPath });
  let releaseStop!: () => void;
  const allowStop = new Promise<void>(resolve => { releaseStop = resolve; });
  try {
    const project = await registerTestProject(app, rootPath);
    const session = await openTestSession(app, project);
    const path = `/api/sessions/${session.id}`;
    const live = pool.peek(session.id)!;
    const stop = live.stop.bind(live);
    vi.spyOn(live, "stop").mockImplementation(async () => {
      await allowStop;
      await stop();
    });
    const closing = pool.close(session.id);

    const openSpy = vi.spyOn(pool, "open");
    const rest = app.request(path, { method: "POST" });
    const ws = app.request(`/ws/sessions/${session.id}`, { headers: { upgrade: "websocket" } });
    await vi.waitFor(() => expect(openSpy).toHaveBeenCalledTimes(2));

    const closeSpy = vi.spyOn(pool, "close");
    const archiving = app.request(path, { method: "PATCH", body: JSON.stringify({ archived: true }) });
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));
    releaseStop();

    const [archived, opened, upgraded] = await Promise.all([archiving, rest, ws, closing]);
    expect(archived.status).toBe(200);
    expect(opened.status).toBe(409);
    expect(upgraded.status).toBe(409);
    expect(pool.peek(session.id)).toBeUndefined();
  } finally {
    releaseStop();
    await pool.shutdown();
  }
});

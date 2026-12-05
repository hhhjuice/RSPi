import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { SessionPool } from "../sessions/pool.js";
import { archivedSession, Catalog, type StoredSession } from "./catalog.js";
import { jsonObject } from "./json-store.js";

function nameFrom(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim()) throw new HTTPException(400, { message: "名称不能为空" });
  return value.trim();
}

export function projectRoutes(catalog: Catalog, pool: SessionPool) {
  const app = new Hono();
  const summary = (session: StoredSession) => {
    const { id, projectId, name, updatedAt, archived } = session;
    return {
      id,
      projectId,
      name,
      updatedAt,
      ...(archived ? { archived: true } : {}),
      state: pool.peek(id, session)?.state ?? { status: "reclaimed" as const },
    };
  };
  app.get("/api/projects", async c => c.json((await catalog.projects()).map(p => catalog.withTrust(p))));
  app.post("/api/projects", async c => {
    const body = await jsonObject(c);
    if (typeof body.rootPath !== "string") throw new HTTPException(400, { message: "缺少 rootPath" });
    return c.json(catalog.withTrust(await catalog.register(body.rootPath, nameFrom(body.name))), 201);
  });
  app.put("/api/projects/:pid/trust", async c => {
    const body = await jsonObject(c);
    if (typeof body.trusted !== "boolean") throw new HTTPException(400, { message: "需要布尔值 trusted" });
    const project = await catalog.project(c.req.param("pid"));
    catalog.setTrust(project, body.trusted);
    pool.notifyProjectChange(undefined, { customType: "rspi-settings", data: { section: "project-trust" } });
    await pool.applyProjectTrust(project.rootPath);
    return c.json(catalog.withTrust(project));
  });
  async function unregister(c: Context, id: unknown) {
    if (typeof id !== "string" || !id) throw new HTTPException(400, { message: "缺少项目 ID" });
    const project = await catalog.remove(id);
    await pool.closeProject(project.rootPath, project.id);
    return c.body(null, 204);
  }
  app.delete("/api/projects/:pid", c => unregister(c, c.req.param("pid")));
  app.delete("/api/projects", async c => unregister(c, c.req.query("id") ?? (await jsonObject(c)).id));
  app.get("/api/projects/:pid/sessions", async c => {
    const project = await catalog.project(c.req.param("pid"));
    return c.json((await catalog.sessions(project)).map(summary));
  });
  app.post("/api/projects/:pid/sessions", async c => {
    const project = await catalog.project(c.req.param("pid"));
    const raw = await c.req.text();
    let name: string | undefined;
    if (raw.trim()) name = nameFrom((await jsonObject(c)).name);
    return c.json(summary(await catalog.createSession(project, name)), 201);
  });
  app.get("/api/sessions/:sid", async c => c.json(summary(await catalog.session(c.req.param("sid")))));
  app.post("/api/sessions/:sid", async c => {
    const session = await catalog.session(c.req.param("sid"));
    await catalog.openSession(session, pool);
    return c.json(summary(session));
  });
  app.patch("/api/sessions/:sid", async c => {
    const body = await jsonObject(c);
    const hasName = Object.hasOwn(body, "name");
    const hasArchived = Object.hasOwn(body, "archived");
    if (!hasName && !hasArchived) throw new HTTPException(400, { message: "缺少更新字段" });
    const nextName = hasName ? nameFrom(body.name) : undefined;
    if (hasName && !nextName) throw new HTTPException(400, { message: "名称不能为空" });
    if (hasArchived && typeof body.archived !== "boolean") {
      throw new HTTPException(400, { message: "需要布尔值 archived" });
    }
    let session = await catalog.session(c.req.param("sid"));
    if (nextName) {
      if (session.archived) throw archivedSession();
      session = await catalog.renameSession(session, nextName, pool.peek(session.id, session));
    }
    if (hasArchived) {
      const archived = body.archived as boolean;
      await catalog.setSessionArchived(session.id, archived);
      if (archived) await pool.close(session.id, session);
      session = { ...session, archived };
    }
    return c.json(summary(session));
  });
  app.delete("/api/sessions/:sid", async c => {
    const permanent = c.req.query("permanent") === "true" || c.req.query("permanent") === "1";
    const session = await catalog.session(c.req.param("sid"), false);
    await pool.close(session.id, session);
    if (permanent) await catalog.deleteSession(session);
    return c.body(null, 204);
  });
  app.get("/api/sessions/:sid/commands", async c => {
    const session = await catalog.session(c.req.param("sid"), false);
    const live = pool.peek(session.id, session);
    if (!live) return c.json({ commands: [] });
    try {
      const commands = await live.getCommands();
      return c.json({ commands });
    } catch {
      return c.json({ commands: [] });
    }
  });
  app.get("/api/sessions/:sid/entries", async c => {
    const session = await catalog.session(c.req.param("sid"), false);
    const since = c.req.query("since");
    // 旧格式会生成新的条目 ID。由同一 RPC 子进程执行并持久化 Pi 原生迁移，
    // 后续的 REST 分页与 WebSocket 重放才能共享同一组游标。
    const live = pool.peek(session.id, session) ??
      (!session.archived && session.formatVersion < CURRENT_SESSION_VERSION
        ? await catalog.openSession(session, pool)
        : undefined);
    return c.json(live ? await live.getEntries(since) : await catalog.history(session, since));
  });
  return app;
}

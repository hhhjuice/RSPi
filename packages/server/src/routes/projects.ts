import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { SessionPool } from "../sessions/pool.js";
import { archivedSession, Catalog, type StoredSession } from "./catalog.js";
import { jsonObject } from "./json-store.js";

const nameFrom = (v: unknown) => {
  if (v === undefined) return;
  if (typeof v !== "string" || !v.trim()) throw new HTTPException(400, { message: "名称不能为空" });
  return v.trim();
};

export function projectRoutes(catalog: Catalog, pool: SessionPool) {
  const app = new Hono();
  const summary = (s: StoredSession) => ({
    id: s.id, projectId: s.projectId, name: s.name, updatedAt: s.updatedAt,
    ...(s.archived ? { archived: true } : {}),
    state: pool.peek(s.id, s)?.state ?? { status: "reclaimed" as const },
  });
  const unregister = async (c: Context, id: unknown) => {
    if (typeof id !== "string" || !id) throw new HTTPException(400, { message: "缺少项目 ID" });
    const p = await catalog.remove(id);
    await pool.closeProject(p.rootPath, p.id);
    return c.body(null, 204);
  };

  app.get("/api/projects", async (c) => c.json((await catalog.projects()).map((p) => catalog.withTrust(p))));
  app.post("/api/projects", async (c) => {
    const body = await jsonObject(c);
    if (typeof body.rootPath !== "string") throw new HTTPException(400, { message: "缺少 rootPath" });
    return c.json(catalog.withTrust(await catalog.register(body.rootPath, nameFrom(body.name))), 201);
  });
  app.put("/api/projects/:pid/trust", async (c) => {
    const body = await jsonObject(c);
    if (typeof body.trusted !== "boolean") throw new HTTPException(400, { message: "需要布尔值 trusted" });
    const project = await catalog.project(c.req.param("pid"));
    catalog.setTrust(project, body.trusted);
    pool.notifyProjectChange(undefined, { customType: "rspi-settings", data: { section: "project-trust" } });
    await pool.applyProjectTrust(project.rootPath);
    return c.json(catalog.withTrust(project));
  });
  app.delete("/api/projects/:pid", (c) => unregister(c, c.req.param("pid")));
  app.delete("/api/projects", async (c) => unregister(c, c.req.query("id") ?? (await jsonObject(c)).id));
  app.get("/api/projects/:pid/sessions", async (c) => {
    const project = await catalog.project(c.req.param("pid"));
    pool.warmStandby(project.rootPath);
    return c.json((await catalog.sessions(project)).map(summary));
  });
  app.post("/api/projects/:pid/sessions", async (c) => {
    const project = await catalog.project(c.req.param("pid"));
    const raw = await c.req.text();
    pool.warmStandby(project.rootPath);
    return c.json(summary(await catalog.createSession(project, raw.trim() ? nameFrom((await jsonObject(c)).name) : undefined)), 201);
  });
  app.get("/api/sessions/:sid", async (c) => c.json(summary(await catalog.session(c.req.param("sid")))));
  app.post("/api/sessions/:sid", async (c) => {
    const s = await catalog.session(c.req.param("sid"));
    await catalog.openSession(s, pool);
    return c.json(summary(s));
  });
  app.patch("/api/sessions/:sid", async (c) => {
    const body = await jsonObject(c), hasName = Object.hasOwn(body, "name"), hasArchived = Object.hasOwn(body, "archived");
    if (!hasName && !hasArchived) throw new HTTPException(400, { message: "缺少更新字段" });
    const nextName = hasName ? nameFrom(body.name) : undefined;
    if (hasName && !nextName) throw new HTTPException(400, { message: "名称不能为空" });
    if (hasArchived && typeof body.archived !== "boolean") throw new HTTPException(400, { message: "需要布尔值 archived" });
    let s = await catalog.session(c.req.param("sid"));
    if (nextName) { if (s.archived) throw archivedSession(); s = await catalog.renameSession(s, nextName, pool.peek(s.id, s)); }
    if (hasArchived) {
      const archived = body.archived as boolean;
      await catalog.setSessionArchived(s.id, archived);
      if (archived) await pool.close(s.id, s);
      s = { ...s, archived };
    }
    return c.json(summary(s));
  });
  app.delete("/api/sessions/:sid", async (c) => {
    const permanent = c.req.query("permanent") === "true" || c.req.query("permanent") === "1";
    const s = await catalog.session(c.req.param("sid"), false);
    await pool.close(s.id, s);
    if (permanent) await catalog.deleteSession(s);
    return c.body(null, 204);
  });
  app.get("/api/sessions/:sid/commands", async (c) => {
    const s = await catalog.session(c.req.param("sid"), false), live = pool.peek(s.id, s);
    if (!live) return c.json({ commands: [] });
    try { return c.json({ commands: await live.getCommands() }); } catch { return c.json({ commands: [] }); }
  });
  app.get("/api/sessions/:sid/entries", async (c) => {
    const s = await catalog.session(c.req.param("sid"), false), since = c.req.query("since");
    const live = pool.peek(s.id, s) ?? (!s.archived && s.formatVersion < CURRENT_SESSION_VERSION ? await catalog.openSession(s, pool) : undefined);
    return c.json(live ? await live.getEntries(since) : await catalog.history(s, since));
  });
  return app;
}

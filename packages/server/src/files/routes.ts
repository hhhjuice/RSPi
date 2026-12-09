import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { getProjectPaths } from "@rspi/core/paths";
import type { Project, WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getMimeType } from "hono/utils/mime";
import { atomicWriteText, jsonObject } from "../routes/json-store.js";
import { getCachedViewPng } from "../views/cache.js";
import { contains, ensureProjectDirectory, fileError, insideDir, openAllowedFile, resolveAllowedFile } from "./paths.js";
import { uploadFile } from "./upload.js";

const MEMORY_FILES = new Set(["project.md", "datasets.md", "lessons.md"]);
const VIEW_PNG_RE = /^\.pi\/rspi\/views-cache\/[0-9a-f]{64}\.png$/;

function byteRange(header: string, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (!m[1] && !m[2]) || size === 0) return;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : undefined;
}

function responseHeaders(path: string, download: boolean, etag?: string) {
  const type = extname(path).toLowerCase() === ".geojson" ? "application/geo+json" : getMimeType(path);
  const inline = Boolean(type && /^(?:image\/(?:tiff|jpeg|png|gif|webp|avif|bmp)|application\/(?:geo\+)?json|text\/(?:plain|csv))(?:;|$)/i.test(type));
  const h = new Headers({
    "Content-Type": inline ? type! : "application/octet-stream", "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": etag ? "private, max-age=31536000, immutable" : "private, no-cache",
    ...(etag ? { ETag: etag } : {}),
  });
  if (download || !inline) {
    const name = encodeURIComponent(basename(path)).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    h.set("Content-Disposition", "attachment; filename*=UTF-8''" + name);
  }
  return h;
}

async function checkMemory(root: string, dir: string, file: string) {
  const target = join(dir, file);
  const info = await lstat(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") fileError(e); });
  if (info && (!info.isFile() || await resolveAllowedFile(root, target) !== target)) {
    throw new HTTPException(403, { message: "项目记忆必须是目录内的普通文件" });
  }
  return target;
}

export function fileRoutes(getProject: (id: string) => Promise<Project>, dataRoots: readonly string[], notify?: (pid: string, c: WorkspaceChange) => void): Hono {
  const app = new Hono();
  app.get("/api/files/:pid/*", async (c) => {
    const project = await getProject(c.req.param("pid"));
    let path: string;
    try { path = decodeURIComponent(new URL(c.req.url).pathname.split("/").slice(4).join("/")); }
    catch { throw new HTTPException(400, { message: "Invalid encoded file path" }); }
    const download = c.req.query("download") !== undefined, reqRange = c.req.header("range"), isView = VIEW_PNG_RE.test(path);
    if (isView && !download && reqRange === undefined) {
      const st = await lstat(join(project.rootPath, path)).catch(() => undefined);
      const mem = st?.isFile() && !st.isSymbolicLink() ? await getCachedViewPng(await resolveAllowedFile(project.rootPath, path, dataRoots)) : undefined;
      if (mem) {
        const headers = responseHeaders(path, false, mem.etag);
        if (c.req.header("if-none-match") === mem.etag) return new Response(null, { status: 304, headers });
        headers.set("Content-Length", String(mem.bytes.byteLength));
        return new Response(c.req.method === "HEAD" ? null : mem.bytes.slice(), { status: 200, headers });
      }
    }
    const { handle, size } = await openAllowedFile(project.rootPath, path, dataRoots);
    let streaming = false;
    try {
      const etag = isView ? `"${basename(path, ".png")}"` : undefined;
      const headers = responseHeaders(path, download, etag);
      if (etag && !download && reqRange === undefined && c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
      const range = reqRange === undefined ? undefined : byteRange(reqRange, size);
      if (reqRange !== undefined && !range) {
        headers.set("Content-Range", "bytes */" + size); headers.set("Content-Length", "0");
        return new Response(null, { status: 416, headers });
      }
      if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      headers.set("Content-Length", String(range ? range.end - range.start + 1 : size));
      const opts = { status: range ? 206 : 200, headers };
      if (!size || c.req.method === "HEAD") return new Response(null, opts);
      streaming = true;
      return new Response(Readable.toWeb(handle.createReadStream(range ?? { end: size - 1 }), {
        strategy: { highWaterMark: 64 * 1024, size: (b: Uint8Array) => b.byteLength },
      }), opts);
    } finally { if (!streaming) await handle.close(); }
  });
  app.post("/api/projects/:pid/uploads", async (c) => {
    const project = await getProject(c.req.param("pid"));
    const path = await uploadFile(c.req.raw, project.rootPath, { autoRename: c.req.query("rename") === "true" || c.req.query("rename") === "1" });
    notify?.(project.id, { customType: "rspi-files", data: { paths: [path] } });
    return c.json({ path }, 201);
  });
  app.delete("/api/projects/:pid/files/*", async (c) => {
    const project = await getProject(c.req.param("pid"));
    let req: string;
    try { req = decodeURIComponent(new URL(c.req.url).pathname.split("/").slice(5).join("/")); }
    catch { throw new HTTPException(400, { message: "无效的文件路径" }); }
    const norm = req.replace(/\\/g, "/");
    if (!norm || norm.includes("\0") || norm.split("/").includes("..")) throw new HTTPException(400, { message: "无效的文件路径" });
    if (!norm.startsWith("inputs/")) throw new HTTPException(403, { message: "仅允许删除已上传的输入文件" });
    const root = await realpath(project.rootPath).catch(fileError), inputsDir = await resolveAllowedFile(root, "inputs"), rawTarget = join(root, norm);
    const info = await lstat(rawTarget).catch(fileError);
    if (info.isSymbolicLink()) throw new HTTPException(403, { message: "禁止删除符号链接" });
    if (!info.isFile()) throw new HTTPException(409, { message: "只能删除普通文件" });
    if (!contains(inputsDir, await realpath(dirname(rawTarget)).catch(fileError))) throw new HTTPException(403, { message: "文件不在允许删除的目录内" });
    const canonical = await realpath(rawTarget).catch(fileError);
    if (!insideDir(inputsDir, canonical)) throw new HTTPException(403, { message: "文件不在允许删除的目录内" });
    await unlink(canonical).catch(fileError);
    notify?.(project.id, { customType: "rspi-files", data: { paths: [relative(root, canonical).split(sep).join("/")] } });
    return c.body(null, 204);
  });
  app.get("/api/projects/:pid/tree", async (c) => {
    const project = await getProject(c.req.param("pid"));
    const root = await resolveAllowedFile(project.rootPath, "."), req = c.req.query("path") || ".";
    const dir = req === "." ? root : await resolveAllowedFile(root, req), path = relative(root, dir).split(sep).join("/") || ".";
    const entries = (await readdir(dir, { withFileTypes: true }).catch(fileError))
      .filter((e) => e.isDirectory() || e.isFile())
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((e) => ({ name: e.name, path: posix.join(path, e.name), type: e.isDirectory() ? "directory" : "file" }));
    return c.json({ path, entries });
  });
  app.get("/api/projects/:pid/memory/:file", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid")), file = c.req.param("file");
    if (!MEMORY_FILES.has(file)) throw new HTTPException(404, { message: "未知的项目记忆文件" });
    try {
      const target = await checkMemory(rootPath, await resolveAllowedFile(rootPath, getProjectPaths(rootPath).memoryDir), file);
      const { handle } = await openAllowedFile(rootPath, target);
      try { return c.json({ file, content: await handle.readFile("utf8") }); } finally { await handle.close(); }
    } catch (e) { if (e instanceof HTTPException && e.status === 404) return c.json({ file, content: "" }); throw e; }
  });
  app.put("/api/projects/:pid/memory/:file", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid")), file = c.req.param("file");
    if (!MEMORY_FILES.has(file)) throw new HTTPException(404, { message: "未知的项目记忆文件" });
    const { content } = await jsonObject(c);
    if (typeof content !== "string") throw new HTTPException(400, { message: "记忆内容必须是字符串" });
    const memoryDir = getProjectPaths(rootPath).memoryDir, dir = await ensureProjectDirectory(rootPath, relative(rootPath, memoryDir));
    await atomicWriteText(await checkMemory(rootPath, dir, file), content, {
      validate: async () => { if (await resolveAllowedFile(rootPath, memoryDir) !== dir) throw new HTTPException(409, { message: "项目记忆目录已改变" }); },
    }).catch(fileError);
    notify?.(c.req.param("pid"), { customType: "rspi-memory", data: { path: file } });
    return c.json({ file, content });
  });
  return app;
}

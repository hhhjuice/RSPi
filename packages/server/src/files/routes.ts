import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getMimeType } from "hono/utils/mime";
import type { Project, WorkspaceChange } from "@rspi/protocol";
import { jsonObject } from "../routes/json-store.js";
import { readProjectMemory, writeProjectMemory } from "./memory.js";
import { fileError, openAllowedFile, resolveAllowedFile } from "./paths.js";
import { uploadFile } from "./upload.js";

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start <= end) return { start, end };
}

function responseHeaders(path: string, download: boolean) {
  const extension = extname(path).toLowerCase();
  const type = extension === ".geojson" ? "application/geo+json" : getMimeType(path);
  const safeInline = type && /^(?:image\/(?:tiff|jpeg|png|gif|webp|avif|bmp)|application\/(?:geo\+)?json|text\/(?:plain|csv))(?:;|$)/i.test(type);
  const headers = new Headers({
    "Content-Type": safeInline ? type : "application/octet-stream",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "private, no-cache",
  });
  if (download || !safeInline) {
    const name = encodeURIComponent(basename(path)).replace(/['()*]/g, (c) =>
      "%" + c.charCodeAt(0).toString(16).toUpperCase());
    headers.set("Content-Disposition", "attachment; filename*=UTF-8''" + name);
  }
  return headers;
}

export function fileRoutes(
  getProject: (id: string) => Promise<Project>, dataRoots: readonly string[],
  notify?: (projectId: string, change: WorkspaceChange) => void,
): Hono {
  const app = new Hono();
  app.get("/api/files/:pid/*", async (c) => {
    const project = await getProject(c.req.param("pid"));
    let path: string;
    try {
      // Read the original spelling so escaped separators and literal percent signs decode once.
      path = decodeURIComponent(new URL(c.req.url).pathname.split("/").slice(4).join("/"));
    } catch {
      throw new HTTPException(400, { message: "Invalid encoded file path" });
    }
    const { handle, size } = await openAllowedFile(project.rootPath, path, dataRoots);
    let streaming = false;
    try {
      const headers = responseHeaders(path, c.req.query("download") !== undefined);
      const requested = c.req.header("range");
      const range = requested === undefined ? undefined : byteRange(requested, size);
      if (requested !== undefined && !range) {
        headers.set("Content-Range", "bytes */" + size);
        headers.set("Content-Length", "0");
        return new Response(null, { status: 416, headers });
      }
      if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      headers.set("Content-Length", String(range ? range.end - range.start + 1 : size));
      const options = { status: range ? 206 : 200, headers };
      if (!size || c.req.method === "HEAD") return new Response(null, options);
      const stream = handle.createReadStream(range ?? { end: size - 1 });
      const body = Readable.toWeb(stream, {
        strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
      });
      const response = new Response(body, options);
      streaming = true;
      return response;
    } finally {
      if (!streaming) await handle.close();
    }
  });
  app.post("/api/projects/:pid/uploads", async (c) => {
    const project = await getProject(c.req.param("pid"));
    const rename = c.req.query("rename");
    const autoRename = rename === "true" || rename === "1";
    const path = await uploadFile(c.req.raw, project.rootPath, { autoRename });
    notify?.(project.id, { customType: "rspi-files", data: { paths: [path] } });
    return c.json({ path }, 201);
  });
  app.delete("/api/projects/:pid/files/*", async (c) => {
    const project = await getProject(c.req.param("pid"));
    let requested: string;
    try {
      requested = decodeURIComponent(new URL(c.req.url).pathname.split("/").slice(5).join("/"));
    } catch {
      throw new HTTPException(400, { message: "无效的文件路径" });
    }
    const normalized = requested.replace(/\\/g, "/");
    if (!normalized || normalized.includes("\0") || normalized.split("/").includes("..")) {
      throw new HTTPException(400, { message: "无效的文件路径" });
    }
    if (!normalized.startsWith("inputs/")) {
      throw new HTTPException(403, { message: "仅允许删除已上传的输入文件" });
    }
    const root = await realpath(project.rootPath).catch(fileError);
    const inputsDir = await resolveAllowedFile(root, "inputs");
    const rawTarget = join(root, normalized);
    const info = await lstat(rawTarget).catch(fileError);
    if (info.isSymbolicLink()) throw new HTTPException(403, { message: "禁止删除符号链接" });
    if (!info.isFile()) throw new HTTPException(409, { message: "只能删除普通文件" });
    const parentDir = await realpath(dirname(rawTarget)).catch(fileError);
    const parentRel = relative(inputsDir, parentDir);
    if (parentRel === ".." || parentRel.startsWith(".." + sep) || isAbsolute(parentRel)) {
      throw new HTTPException(403, { message: "文件不在允许删除的目录内" });
    }
    const canonical = await realpath(rawTarget).catch(fileError);
    const targetRel = relative(inputsDir, canonical);
    if (!targetRel || targetRel === ".." || targetRel.startsWith(".." + sep) || isAbsolute(targetRel)) {
      throw new HTTPException(403, { message: "文件不在允许删除的目录内" });
    }
    await unlink(canonical).catch(fileError);
    const projectRel = relative(root, canonical).split(sep).join("/");
    notify?.(project.id, { customType: "rspi-files", data: { paths: [projectRel] } });
    return c.body(null, 204);
  });
  app.get("/api/projects/:pid/tree", async (c) => {
    const project = await getProject(c.req.param("pid"));
    const root = await resolveAllowedFile(project.rootPath, ".");
    const requested = c.req.query("path") || ".";
    const directory = requested === "." ? root : await resolveAllowedFile(root, requested);
    const path = relative(root, directory).split(sep).join("/") || ".";
    const children = await readdir(directory, { withFileTypes: true }).catch(fileError);
    const entries = children.filter(entry => entry.isDirectory() || entry.isFile())
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map(entry => ({ name: entry.name, path: posix.join(path, entry.name), type: entry.isDirectory() ? "directory" : "file" }));
    return c.json({ path, entries });
  });
  app.get("/api/projects/:pid/memory/:file", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid"));
    const file = c.req.param("file");
    return c.json({ file, content: await readProjectMemory(rootPath, file) });
  });
  app.put("/api/projects/:pid/memory/:file", async (c) => {
    const { rootPath } = await getProject(c.req.param("pid"));
    const file = c.req.param("file");
    const { content } = await jsonObject(c);
    if (typeof content !== "string") throw new HTTPException(400, { message: "记忆内容必须是字符串" });
    await writeProjectMemory(rootPath, file, content);
    notify?.(c.req.param("pid"), { customType: "rspi-memory", data: { path: file } });
    return c.json({ file, content });
  });
  return app;
}

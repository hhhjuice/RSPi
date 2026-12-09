import { randomUUID } from "node:crypto";
import { link, lstat, open, unlink } from "node:fs/promises";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import busboy from "busboy";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "./paths.js";

const MAX_BYTES = 255;
function truncateUtf8(v: string, max: number) {
  let out = "", b = 0;
  for (const ch of v) { const n = Buffer.byteLength(ch); if (b + n > max) break; out += ch; b += n; }
  return out;
}
function numbered(name: string, i: number) {
  const ext = extname(name), stem = ext && ext.length < name.length ? name.slice(0, -ext.length) : name;
  const suffix = `-${i}${ext}`;
  if (Buffer.byteLength(stem + suffix) <= MAX_BYTES) return stem + suffix;
  const sb = Buffer.byteLength(suffix);
  return sb >= MAX_BYTES ? `-${i}${truncateUtf8(ext, MAX_BYTES - Buffer.byteLength(`-${i}`))}` : truncateUtf8(stem, MAX_BYTES - sb) + suffix;
}

export async function runMultipart(
  request: Request,
  limits: busboy.Limits,
  setup: (p: busboy.Busboy) => { getFailure: () => Error | undefined; finalize?: () => Promise<void> },
  msg = { type: "Expected a multipart file upload", boundary: "Invalid multipart boundary", incomplete: "Incomplete multipart upload" },
) {
  const type = request.headers.get("Content-Type") ?? "";
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(type) || !request.body) throw new HTTPException(400, { message: msg.type });
  let parser: busboy.Busboy;
  try { parser = busboy({ headers: { "content-type": type }, preservePath: true, defParamCharset: "utf8", limits }); }
  catch { throw new HTTPException(400, { message: msg.boundary }); }
  const hooks = setup(parser);
  let pipeErr: Error | undefined;
  try { await pipeline(Readable.fromWeb(request.body), parser); }
  catch { pipeErr = new HTTPException(400, { message: msg.incomplete }); }
  finally { await hooks.finalize?.(); }
  const err = hooks.getFailure() ?? pipeErr;
  if (err) throw err;
}

export async function uploadFile(request: Request, root: string, options?: { autoRename?: boolean }): Promise<string> {
  const dir = await ensureProjectDirectory(root, "inputs");
  const stagePath = join(dir, ".upload-" + randomUUID());
  const stage = await open(stagePath, "wx", 0o600).catch(fileError);
  const created = await stage.stat();
  const isOurs = async () => {
    try {
      if (await resolveAllowedFile(root, stagePath) !== stagePath) return false;
      const cur = await lstat(stagePath);
      return cur.isFile() && cur.dev === created.dev && cur.ino === created.ino;
    } catch (e) {
      if ((e instanceof HTTPException && (e.status === 404 || e.status === 403)) || (e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  };
  try {
    if (!await isOurs()) throw new HTTPException(409, { message: "Upload staging file changed" });
    let filename: string | undefined, write: Promise<void> | undefined, failure: Error | undefined;
    await runMultipart(request, { files: 1, fields: 0 }, (parser) => {
      parser.on("filesLimit", () => { failure = new HTTPException(400, { message: "Expected one file" }); });
      parser.on("file", (field, part, info) => {
        if (field !== "file" || !info.filename || info.filename === "." || info.filename === ".." ||
            /[/\\\x00-\x1f\x7f]/.test(info.filename) || Buffer.byteLength(info.filename) > MAX_BYTES) {
          failure = new HTTPException(400, { message: "Invalid upload filename or field" });
          part.on("error", () => {}); part.resume(); return;
        }
        filename = info.filename;
        write = stage.writeFile(part).catch((e: NodeJS.ErrnoException) => {
          if (e.code && !["ABORT_ERR", "ERR_STREAM_PREMATURE_CLOSE"].includes(e.code)) failure ??= e;
          parser.destroy(e);
        });
      });
      return { getFailure: () => failure, finalize: async () => { await write; } };
    });
    if (!filename) throw new HTTPException(400, { message: "Missing file field" });
    if (await ensureProjectDirectory(root, "inputs") !== dir || !await isOurs()) throw new HTTPException(409, { message: "Upload directory changed" });
    const max = options?.autoRename ? 99 : 1;
    for (let i = 1; i <= max; i++) {
      const target = i === 1 ? filename : numbered(filename, i);
      try { await link(stagePath, join(dir, target)); return "inputs/" + target; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST" && i < max) continue;
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HTTPException(409, { message: "File already exists" });
        fileError(e);
      }
    }
    throw new HTTPException(409, { message: "File already exists" });
  } finally {
    try { if (await isOurs()) await unlink(stagePath).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; }); }
    finally { await stage.close(); }
  }
}

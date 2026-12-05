import { randomUUID } from "node:crypto";
import { link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import busboy from "busboy";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "./paths.js";

const MAX_FILENAME_BYTES = 255;

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function numberedFilename(filename: string, index: number): string {
  const ext = extname(filename);
  const stem = ext && ext.length < filename.length ? filename.slice(0, -ext.length) : filename;
  const suffix = `-${index}${ext}`;
  const candidate = `${stem}${suffix}`;
  if (Buffer.byteLength(candidate) <= MAX_FILENAME_BYTES) return candidate;
  const suffixBytes = Buffer.byteLength(suffix);
  if (suffixBytes >= MAX_FILENAME_BYTES) {
    const prefix = `-${index}`;
    return `${prefix}${truncateUtf8(ext, MAX_FILENAME_BYTES - Buffer.byteLength(prefix))}`;
  }
  return `${truncateUtf8(stem, MAX_FILENAME_BYTES - suffixBytes)}${suffix}`;
}

function badMultipart(message: string) {
  return new HTTPException(400, { message });
}

async function receiveFile(request: Request, stage: FileHandle): Promise<string> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(type) || !request.body) {
    throw badMultipart("Expected a multipart file upload");
  }
  let parser: busboy.Busboy;
  try {
    parser = busboy({
      headers: { "content-type": type },
      preservePath: true,
      defParamCharset: "utf8",
      limits: { files: 1, fields: 0 },
    });
  } catch {
    throw badMultipart("Invalid multipart boundary");
  }

  let filename: string | undefined;
  let write: Promise<void> | undefined;
  let failure: Error | undefined;
  parser.on("filesLimit", () => { failure = badMultipart("Expected one file"); });
  parser.on("file", (field, part, info) => {
    if (field !== "file" || !info.filename || info.filename === "." || info.filename === ".." ||
        /[/\\\x00-\x1f\x7f]/.test(info.filename) || Buffer.byteLength(info.filename) > MAX_FILENAME_BYTES) {
      failure = badMultipart("Invalid upload filename or field");
      part.on("error", () => {});
      part.resume();
      return;
    }
    filename = info.filename;
    // FileHandle consumes the async iterable a chunk at a time and stays open through publication.
    write = stage.writeFile(part).catch((error: NodeJS.ErrnoException) => {
      if (error.code && !["ABORT_ERR", "ERR_STREAM_PREMATURE_CLOSE"].includes(error.code)) failure ??= error;
      parser.destroy(error);
    });
  });
  try {
    await pipeline(Readable.fromWeb(request.body), parser);
  } catch {
    failure ??= badMultipart("Incomplete multipart upload");
  } finally {
    await write;
  }
  if (failure) throw failure;
  if (!filename) throw badMultipart("Missing file field");
  return filename;
}

export async function uploadFile(
  request: Request,
  root: string,
  options?: { autoRename?: boolean },
): Promise<string> {
  const directory = await ensureProjectDirectory(root, "inputs");
  const stagePath = join(directory, ".upload-" + randomUUID());
  const stage = await open(stagePath, "wx", 0o600).catch(fileError);
  const created = await stage.stat();
  async function isOurStage(): Promise<boolean> {
    try {
      const canonical = await resolveAllowedFile(root, stagePath);
      if (canonical !== stagePath) return false;
      const current = await lstat(canonical);
      return current.isFile() && current.dev === created.dev && current.ino === created.ino;
    } catch (error) {
      if (error instanceof HTTPException && (error.status === 404 || error.status === 403)) return false;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  try {
    if (!await isOurStage()) throw new HTTPException(409, { message: "Upload staging file changed" });
    const filename = await receiveFile(request, stage);
    // Recheck the directory after the stream finishes. A hard link publishes atomically
    // and leaves existing destinations (including symlinks) untouched.
    const current = await ensureProjectDirectory(root, "inputs");
    if (current !== directory || !await isOurStage()) {
      throw new HTTPException(409, { message: "Upload directory changed" });
    }
    const maxAttempts = options?.autoRename ? 99 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const targetName = attempt === 1 ? filename : numberedFilename(filename, attempt);
      try {
        await link(stagePath, join(directory, targetName));
        return "inputs/" + targetName;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          if (attempt < maxAttempts) continue;
          throw new HTTPException(409, { message: "File already exists" });
        }
        fileError(error);
      }
    }
    throw new HTTPException(409, { message: "File already exists" });
  } finally {
    try {
      if (await isOurStage()) {
        await unlink(stagePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    } finally {
      await stage.close();
    }
  }
}

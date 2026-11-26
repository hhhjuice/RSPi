import { constants, createReadStream, openSync, fstatSync } from "node:fs";
import { lstat, open, rm, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { RspiConfig } from "../config.js";
import type { FileSet } from "./files.js";

export type ServerConfig = RspiConfig["transfer"]["servers"][string];
export interface XferCtx {
  signal: AbortSignal;
  openUpload?: (path: string) => number;
  onProgress(bytes: number, total: number): void;
}
export interface DownloadRef {
  url: string;
  name: string;
  handle: string;
}
export interface TransferAdapter {
  readonly kind: string;
  upload(set: FileSet, ctx: XferCtx): Promise<{ handle: string; expiresAt?: string }>;
  matchDownloadable(result: { content: unknown[]; structuredContent?: unknown }): DownloadRef[];
  download(
    ref: DownloadRef,
    dest: string,
    ctx: XferCtx,
  ): Promise<{ path: string; bytes: number; receivedBytes?: number }>;
}

function receiptValue(receipt: unknown, field?: string): string | undefined {
  if (!field) return;
  let value = receipt;
  for (const key of field
    .replace(/^\$\.?/, "")
    .split(".")
    .filter(Boolean)) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" && value ? value : undefined;
}

function fileUrl(template: string, path: string) {
  const url = new URL(template.replaceAll("{filename}", encodeURIComponent(basename(path))));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("需要 HTTP 传输地址");
  return url;
}

interface DownloadResume {
  offset: number;
  etag: string;
}

const maxEtagBytes = 4096;
const validatorPath = (dest: string) => dest + ".etag";
const strongEtag = (value: string | null): value is string =>
  value !== null && value.endsWith('"') && Buffer.byteLength(value) <= maxEtagBytes &&
  /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);

export async function readDownloadResume(dest: string): Promise<DownloadResume | undefined> {
  try {
    const part = await lstat(dest);
    if (!part.isFile() || !Number.isSafeInteger(part.size) || part.size < 1) return;
    const metadata = await open(validatorPath(dest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await metadata.stat();
      if (!stat.isFile() || stat.size > maxEtagBytes) return;
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await metadata.read(buffer, 0, buffer.length, 0);
      const etag = buffer.toString("utf8", 0, bytesRead);
      if (bytesRead === stat.size && strongEtag(etag)) return { offset: part.size, etag };
    } finally {
      await metadata.close();
    }
  } catch (error) {
    if (!["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function identityEncoding(response: Response): boolean {
  const encoding = response.headers.get("content-encoding");
  return encoding === null || encoding.toLowerCase() === "identity";
}

function rangeTotal(response: Response, resume: DownloadResume): number | undefined {
  if (response.status !== 206 || response.headers.get("etag") !== resume.etag || !identityEncoding(response)) return;
  const range = response.headers.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  if (!range) return;
  const [start, end, total] = range.slice(1).map(Number);
  const length = response.headers.get("content-length");
  if (
    start === resume.offset && Number.isSafeInteger(total) && total > start && end === total - 1 &&
    (length === null || Number(length) === total - start)
  ) return total;
}

export class HttpTransferAdapter implements TransferAdapter {
  readonly kind = "http";
  constructor(private readonly config: ServerConfig) {}

  async upload(set: FileSet, ctx: XferCtx) {
    const upload = this.config.upload;
    if (!upload) throw new Error("服务器没有配置上传端点");
    if (upload.maxBytes !== undefined && set.totalBytes > upload.maxBytes)
      throw new Error("文件集超过上传端点大小上限");
    let bytes = 0;
    const send = async (path: string, template: string) => {
      ctx.signal.throwIfAborted();
      const fd = ctx.openUpload
        ? ctx.openUpload(path)
        : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const input = createReadStream(path, { fd, signal: ctx.signal });
      const size = fstatSync(fd).size;
      const body = Readable.from(
        (async function* () {
          for await (const chunk of input) {
            bytes += chunk.length;
            ctx.onProgress(bytes, set.totalBytes);
            yield chunk;
          }
        })(),
      );
      try {
        const response = await fetch(fileUrl(template, path), {
          method: upload.method ?? "POST",
          redirect: "error",
          body,
          duplex: "half",
          signal: ctx.signal,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(size),
            "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)),
          },
        } as RequestInit);
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("上传失败 HTTP " + response.status);
        }
        return response;
      } finally {
        input.destroy();
        body.destroy();
      }
    };
    const receipt: unknown = await (await send(set.main, upload.url)).json();
    const handle = receiptValue(receipt, upload.receipt.handle);
    if (!handle) throw new Error("上传回执缺少远程句柄");
    const companionUrl = receiptValue(receipt, upload.receipt.companionUrl);
    if (set.companions.length && !companionUrl) throw new Error("上传回执缺少伴随文件端点");
    for (const path of set.companions) {
      const template = new URL(
        companionUrl!.replaceAll("{filename}", "__FILENAME__"),
        fileUrl(upload.url, set.main),
      ).href.replaceAll("__FILENAME__", "{filename}");
      const response = await send(path, template);
      await response.body?.cancel();
    }
    const expiresAt = this.config.handleTtlHours
      ? new Date(Date.now() + this.config.handleTtlHours * 3600000).toISOString()
      : undefined;
    return { handle, expiresAt };
  }

  matchDownloadable(result: { content: unknown[]; structuredContent?: unknown }): DownloadRef[] {
    if (!this.config.download) return [];
    const pattern = new RegExp(this.config.download.urlPattern);
    const found = new Map<string, DownloadRef>();
    function add(raw: string, metadata?: Record<string, unknown>) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        return;
      }
      if (!["http:", "https:"].includes(url.protocol) || !pattern.test(url.href)) return;
      let urlName = basename(url.pathname);
      try {
        urlName = decodeURIComponent(urlName);
      } catch {
        /* Use encoded filename. */
      }
      const name = (typeof metadata?.name === "string" ? metadata.name : urlName)
        .split(/[/\\]/)
        .pop()
        ?.replace(/[\x00-\x1f]/g, "_");
      const handle = metadata?.handle ?? metadata?.path;
      if (!found.has(url.href) || metadata)
        found.set(url.href, {
          url: url.href,
          name: name && name !== "." && name !== ".." ? name : "artifact",
          handle: typeof handle === "string" && handle ? handle : url.href,
        });
    }
    function walk(value: unknown): void {
      if (typeof value === "string") {
        const raw = value.trim();
        if (raw.startsWith("{") || raw.startsWith("[")) {
          try {
            walk(JSON.parse(raw));
            return;
          } catch {
            /* Plain text result. */
          }
        }
        for (const match of raw.matchAll(/https?:\/\/[^\s<>"'\]\[()]+/g))
          add(match[0].replace(/[.,;]+$/, ""));
      } else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        for (const [key, v] of Object.entries(obj)) {
          if (["url", "uri", "downloadUrl", "download_url"].includes(key) && typeof v === "string")
            add(v, obj);
          else if (key !== "data" && key !== "mimeType") walk(v);
        }
      }
    }
    walk(result.content);
    walk(result.structuredContent);
    return [...found.values()];
  }

  async download(ref: DownloadRef, dest: string, ctx: XferCtx) {
    const resumable = this.config.download?.range;
    const saved = resumable ? await readDownloadResume(dest) : undefined;
    const request = (resume?: DownloadResume) => fetch(ref.url, {
      signal: ctx.signal,
      redirect: "error",
      headers: {
        "Accept-Encoding": "identity",
        ...(resume ? { Range: "bytes=" + resume.offset + "-", "If-Range": resume.etag } : {}),
      },
    });
    let response = await request(saved);
    const totalFromRange = saved && rangeTotal(response, saved);
    if (saved && (response.status === 416 || (response.status === 206 && totalFromRange === undefined))) {
      await response.body?.cancel().catch(() => {});
      await rm(validatorPath(dest), { force: true });
      response = await request();
    }
    if (!response.body || (response.status !== 200 && totalFromRange === undefined)) {
      await response.body?.cancel();
      throw new Error("下载失败或断点范围无效 HTTP " + response.status);
    }
    const offset = totalFromRange === undefined ? 0 : saved!.offset;
    const length = identityEncoding(response) ? response.headers.get("content-length") : null;
    const total = totalFromRange ?? (length === null ? undefined : Number(length));
    let bytes = offset;
    let oversized = false;
    const meter = new Transform({
      transform(chunk: Buffer, _, done) {
        if (total !== undefined && bytes + chunk.length > total) {
          oversized = true;
          return done(new Error("下载长度不匹配"));
        }
        bytes += chunk.length;
        ctx.onProgress(bytes, total ?? 0);
        done(null, chunk);
      },
    });
    try {
      if (!offset) await rm(validatorPath(dest), { force: true });
      const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
        (offset ? constants.O_APPEND : constants.O_CREAT | constants.O_TRUNC);
      const file = await open(dest, flags, 0o600);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== offset) {
          await rm(validatorPath(dest), { force: true });
          throw new Error("部分下载文件发生变化");
        }
        // Publish the new validator only after removing any bytes from the old representation.
        const etag = response.headers.get("etag");
        if (!offset && resumable && identityEncoding(response) && strongEtag(etag))
          await writeFile(validatorPath(dest), etag, { flag: "wx", mode: 0o600 });
        await pipeline(Readable.fromWeb(response.body), meter, file.createWriteStream(), { signal: ctx.signal });
      } finally {
        await file.close();
      }
      if (total !== undefined && bytes !== total) throw new Error("下载长度不匹配");
      await rm(validatorPath(dest), { force: true });
      return { path: dest, bytes, receivedBytes: bytes - offset };
    } catch (error) {
      await response.body.cancel().catch(() => {});
      if (oversized) await rm(validatorPath(dest), { force: true });
      throw error;
    }
  }
}

import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getProjectPaths } from "../paths.js";
import { downloadArtifact } from "./artifacts.js";
import { HttpTransferAdapter } from "./http.js";

const ref = { url: "https://fixture.invalid/scene.tif", name: "scene.tif", handle: "scene" };
const adapter = new HttpTransferAdapter({ adapter: "http", download: { urlPattern: "^https:", range: true } });
const origin = { tool: "mcp__lab__compute", toolCallId: "call" };
const request = vi.fn<typeof fetch>();
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "rspi-download-"));
  request.mockReset();
  vi.stubGlobal("fetch", request);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(cwd, { recursive: true, force: true });
});

const context = () => ({ signal: new AbortController().signal, onProgress() {} });
const download = () => downloadArtifact(cwd, "t1", undefined, "lab", adapter, ref, context(), origin);
const requestHeaders = (index: number) => new Headers(request.mock.calls[index]?.[1]?.headers);

function truncated(etag?: string) {
  return new Response("abc", { headers: { "Content-Length": "6", ...(etag ? { ETag: etag } : {}) } });
}

test("resumes the cached bytes of the same representation with If-Range", async () => {
  request.mockResolvedValueOnce(truncated('"v1"'));
  await expect(download()).rejects.toThrow(/下载长度/);
  request.mockResolvedValueOnce(new Response("def", { status: 206, headers: {
    ETag: '"v1"', "Content-Range": "bytes 3-5/6", "Content-Length": "3",
  } }));
  const asset = await download();
  expect(requestHeaders(1).get("Range")).toBe("bytes=3-");
  expect(requestHeaders(1).get("If-Range")).toBe('"v1"');
  expect(await readFile(join(cwd, asset.localPath!), "utf8")).toBe("abcdef");
  expect(await readdir(getProjectPaths(cwd).assetsDir)).toHaveLength(1);
});

test("replaces the partial file when the remote returns a new complete representation", async () => {
  request.mockResolvedValueOnce(truncated('"v1"'));
  await expect(download()).rejects.toThrow(/下载长度/);
  request.mockResolvedValueOnce(new Response("new-data", { headers: { ETag: '"v2"' } }));
  const asset = await download();
  expect(requestHeaders(1).get("If-Range")).toBe('"v1"');
  expect(await readFile(join(cwd, asset.localPath!), "utf8")).toBe("new-data");
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  { name: "mismatched ETag", status: 206, body: "XYZ", headers: { ETag: '"v2"', "Content-Range": "bytes 3-5/6" } },
  { name: "missing ETag", status: 206, body: "XYZ", headers: { "Content-Range": "bytes 3-5/6" } },
  { name: "mismatched range", status: 206, body: "wxyz", headers: { ETag: '"v1"', "Content-Range": "bytes 2-5/6" } },
  { name: "416 with an equal file length", status: 416, body: null, headers: { "Content-Range": "bytes */3" } },
])("restarts once on $name and writes only the full response", async ({ body, status, headers }) => {
  request.mockResolvedValueOnce(truncated('"v1"'));
  await expect(download()).rejects.toThrow(/下载长度/);
  request.mockResolvedValueOnce(new Response(body, { status, headers: headers as Record<string, string> }))
    .mockResolvedValueOnce(new Response("uvwxyz", { headers: { ETag: '"v2"' } }));
  const asset = await download();
  expect(requestHeaders(1).get("If-Range")).toBe('"v1"');
  expect(requestHeaders(2).has("Range")).toBe(false);
  expect(await readFile(join(cwd, asset.localPath!), "utf8")).toBe("uvwxyz");
  expect(request).toHaveBeenCalledTimes(3);
});

test.each([undefined, 'W/"v1"'])("starts over after an interruption with unusable ETag %s", async (etag) => {
  request.mockResolvedValueOnce(truncated(etag));
  await expect(download()).rejects.toThrow(/下载长度/);
  request.mockResolvedValueOnce(new Response("xyz"));
  const asset = await download();
  expect(requestHeaders(1).has("Range")).toBe(false);
  expect(await readFile(join(cwd, asset.localPath!), "utf8")).toBe("xyz");
});

test("ignores an existing partial file without a stored validator", async () => {
  const partial = join(cwd, "legacy.part");
  await writeFile(partial, "old");
  request.mockResolvedValueOnce(new Response("fresh"));
  await adapter.download(ref, partial, context());
  expect(requestHeaders(0).has("Range")).toBe(false);
  expect(await readFile(partial, "utf8")).toBe("fresh");
});

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "./paths.js";
import { fileRoutes } from "./routes.js";

let temp: string;
let root: string;
let data: string;
let outside: string;

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "rspi-files-"));
  [root, data, outside] = ["project", "data", "outside"].map((name) => join(temp, name));
  await Promise.all([root, data, outside].map((dir) => mkdir(dir)));
  await writeFile(join(root, "r.tif"), "0123456789");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

function app() {
  return fileRoutes(async () => ({ id: "p", name: "project", rootPath: root }), [data]);
}

it("notifies the project after successful uploads and memory edits", async () => {
  const changed = vi.fn();
  const routes = fileRoutes(async () => ({id:"p",name:"project",rootPath:root}), [], changed);
  const form = new FormData();
  form.append("file", new File(["pixels"], "scene.tif"));
  expect((await routes.request("/api/projects/p/uploads", {method:"POST",body:form})).status).toBe(201);
  expect(changed).toHaveBeenCalledWith("p", {customType:"rspi-files",data:{paths:["inputs/scene.tif"]}});
  expect((await routes.request("/api/projects/p/memory/project.md",{method:"PUT",body:JSON.stringify({content:"标定完成"})})).status).toBe(200);
  expect(changed).toHaveBeenCalledWith("p",{customType:"rspi-memory",data:{path:"project.md"}});
});

it("resolves configured roots and rejects traversal and external symlinks before serving bytes", async () => {
  await writeFile(join(data, "外 %23.tif"), "external-data");
  await writeFile(join(outside, "x"), "private");
  await symlink(outside, join(root, "escape"));
  const allowed = join(data, "外 %23.tif");
  expect(await resolveAllowedFile(root, allowed, [data])).toBe(await realpath(allowed));
  const response = await app().request("/api/files/p/" + encodeURIComponent(allowed));
  expect(await response.text()).toBe("external-data");
  for (const path of ["escape/x", "escape/../r.tif", "../outside/x", "bad\0name"]) {
    await expect(resolveAllowedFile(root, path, [data])).rejects.toMatchObject({
      status: expect.any(Number),
    });
    const res = await app().request("/api/files/p/" + encodeURIComponent(path));
    expect([400, 403]).toContain(res.status);
  }
});

it("creates project directories safely, including when a parent is a symlink", async () => {
  const expected = join(await realpath(root), ".pi", "sessions");
  expect(await ensureProjectDirectory(root, ".pi/sessions")).toBe(expected);
  await symlink(outside, join(root, "unsafe"));
  await expect(ensureProjectDirectory(root, "unsafe/sub/dir")).rejects.toMatchObject({ status: 403 });
  expect(await readdir(outside)).toEqual([]);
});

it("creates nested project directories with either path separator", async () => {
  const canonical = await realpath(root);
  const expected = join(canonical, ".pi", "rspi", "memory");
  expect(await ensureProjectDirectory(root, ".pi\\rspi/memory")).toBe(expected);
  expect((await stat(expected)).isDirectory()).toBe(true);
});

it("lists one level of the project tree at a time with project-relative paths", async () => {
  await mkdir(join(root, "inputs"));
  await writeFile(join(root, "inputs", "样本.tif"), "raster");
  const routes = app();
  const base = "/api/projects/p/tree";
  const top = await routes.request(base);
  expect(top.status).toBe(200);
  expect(await top.json()).toEqual({ path: ".", entries: [
    { name: "inputs", path: "inputs", type: "directory" },
    { name: "r.tif", path: "r.tif", type: "file" },
  ] });
  const nested = await routes.request(base + "?path=inputs");
  expect(nested.status).toBe(200);
  expect(await nested.json()).toEqual({ path: "inputs", entries: [
    { name: "样本.tif", path: "inputs/样本.tif", type: "file" },
  ] });
  expect((await routes.request(base + "?path=r.tif")).status).toBe(404);
});

it("reads and replaces project Markdown memory, including a new empty document", async () => {
  const routes = app();
  const url = "/api/projects/p/memory/project.md";
  const get = async () => {
    const response = await routes.request(url);
    expect(response.status).toBe(200);
    return response.json();
  };
  const put = (content: unknown) => routes.request(url, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }),
  });
  expect(await get()).toEqual({ file: "project.md", content: "" });
  const content = "# 初始记录\n";
  const created = await put(content);
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({ file: "project.md", content });
  expect(await readFile(join(root, ".pi/rspi/memory/project.md"), "utf8")).toBe(content);
  expect(await get()).toEqual({ file: "project.md", content });
  expect((await put(null)).status).toBe(400);
  expect(await get()).toEqual({ file: "project.md", content });
  expect((await put("")).status).toBe(200);
  expect(await get()).toEqual({ file: "project.md", content: "" });
  expect((await routes.request("/api/projects/p/memory/user.md")).status).toBe(404);
});

it.each([
  ["bytes=2-4", "234", "bytes 2-4/10"],
  ["bytes=-3", "789", "bytes 7-9/10"],
  ["bytes=8-", "89", "bytes 8-9/10"],
  ["bytes=0-99999", "0123456789", "bytes 0-9/10"],
])("serves %s from a COG with range metadata", async (range, bytes, contentRange) => {
  const response = await app().request("/api/files/p/r.tif", { headers: { Range: range } });
  expect(response.status).toBe(206);
  expect(response.headers.get("Content-Range")).toBe(contentRange);
  expect(response.headers.get("Content-Length")).toBe(String(bytes.length));
  expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  expect(response.headers.get("Content-Type")).toBe("image/tiff");
  expect(await response.text()).toBe(bytes);
});

it("returns empty bodies for HEAD and empty files, and 416 for impossible byte ranges", async () => {
  const route = app();
  const head = await route.request("/api/files/p/r.tif", { method: "HEAD" });
  expect(head.headers.get("Content-Length")).toBe("10");
  expect(await head.text()).toBe("");
  const bad = await route.request("/api/files/p/r.tif", { headers: { Range: "bytes=10-" } });
  expect(bad.status).toBe(416);
  expect(bad.headers.get("Content-Range")).toBe("bytes */10");
  await writeFile(join(root, "empty"), "");
  const empty = await route.request("/api/files/p/empty");
  expect(empty.status).toBe(200);
  expect(empty.headers.get("Content-Length")).toBe("0");
  expect(await empty.text()).toBe("");
  expect((await route.request("/api/files/p/empty", { headers: { Range: "bytes=-1" } })).status).toBe(416);
});

it("serves active files and requested downloads as attachments", async () => {
  await writeFile(join(root, "标记.svg"), "<svg/>");
  for (const path of [encodeURIComponent("标记.svg"), "r.tif?download=1"]) {
    const res = await app().request("/api/files/p/" + path);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    await res.arrayBuffer();
  }
});

function upload(filename: string, content: string) {
  const body = new FormData();
  body.append("file", new Blob([content]), filename);
  return app().request("/api/projects/p/uploads", { method: "POST", body });
}

it("publishes a multipart file atomically and preserves existing files on collision", async () => {
  const result = await upload("样本.tif", "raster");
  expect(result.status).toBe(201);
  expect(await result.json()).toEqual({ path: "inputs/样本.tif" });
  expect((await upload("样本.tif", "another")).status).toBe(409);
  expect(await readFile(join(root, "inputs", "样本.tif"), "utf8")).toBe("raster");
  expect(await readdir(join(root, "inputs"))).toEqual(["样本.tif"]);

  // 对话框带 ?rename=true 上传同名文件时自动分配递增后缀，不覆盖原文件
  const body = new FormData();
  body.append("file", new Blob(["second"]), "样本.tif");
  const renamed = await app().request("/api/projects/p/uploads?rename=true", { method: "POST", body });
  expect(renamed.status).toBe(201);
  expect(await renamed.json()).toEqual({ path: "inputs/样本-2.tif" });
  expect(await readFile(join(root, "inputs", "样本.tif"), "utf8")).toBe("raster");
  expect(await readFile(join(root, "inputs", "样本-2.tif"), "utf8")).toBe("second");
});

it("rejects unsafe filenames, symlink destinations and truncated multipart streams", async () => {
  expect((await upload("../escape", "bad")).status).toBe(400);
  await ensureProjectDirectory(root, "inputs");
  await symlink(join(outside, "target"), join(root, "inputs", "x"));
  expect([403, 409]).toContain((await upload("x", "bad")).status);
  const partial = await app().request("/api/projects/p/uploads", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=part" },
    body: '--part\r\nContent-Disposition: form-data; name="file"; filename="incomplete"\r\n\r\npartial',
  });
  expect(partial.status).toBe(400);
  expect(await readdir(join(root, "inputs"))).toEqual(["x"]);
  expect(await readdir(outside)).toEqual([]);
});

it("rejects an uploads directory symlinked outside the project", async () => {
  await symlink(outside, join(root, "inputs"));
  expect((await upload("x", "bad")).status).toBe(403);
  expect(await readdir(outside)).toEqual([]);
});

it("publishes exactly one competing upload and retains all streamed bytes", async () => {
  const first = "A".repeat(1024 * 1024 + 13);
  const second = "B".repeat(1024 * 1024 + 37);
  const [a, b] = await Promise.all([upload("batch.tif", first), upload("batch.tif", second)]);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  expect(await readFile(join(root, "inputs", "batch.tif"), "utf8")).toBe(a.status === 201 ? first : second);
  expect(await readdir(join(root, "inputs"))).toEqual(["batch.tif"]);
});

it("rejects multiple files without publishing the first completed part", async () => {
  const body = new FormData();
  body.append("file", new Blob(["first"]), "a");
  body.append("file", new Blob(["second"]), "b");
  const result = await app().request("/api/projects/p/uploads", { method: "POST", body });
  expect(result.status).toBe(400);
  expect(await readdir(join(root, "inputs"))).toEqual([]);
});

it("streams file bytes to disk before the multipart request has finished", async () => {
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const result = app().request("/api/projects/p/uploads", {
    method: "POST", headers: { "content-type": "multipart/form-data; boundary=chunk" },
    body: body.readable, duplex: "half",
  });
  const length = 256 * 1024;
  await writer.write(Buffer.from('--chunk\r\nContent-Disposition: form-data; name="file"; filename="large.tif"\r\n\r\n'));
  await writer.write(Buffer.alloc(length, 42));
  try {
    await vi.waitFor(async () => {
      const stages = await readdir(join(root, "inputs"));
      expect(stages).toHaveLength(1);
      expect(stages[0]).not.toBe("large.tif");
      expect((await stat(join(root, "inputs", stages[0]))).size).toBeGreaterThan(0);
    });
  } finally {
    await writer.write(Buffer.from("\r\n--chunk--\r\n"));
    await writer.close();
  }
  expect((await result).status).toBe(201);
  expect((await stat(join(root, "inputs", "large.tif"))).size).toBe(length);
});

it("deletes uploaded files strictly within inputs/ and rejects symlinks or out-of-scope paths", async () => {
  const changed = vi.fn();
  const routes = fileRoutes(async () => ({ id: "p", name: "project", rootPath: root }), [data], changed);
  await mkdir(join(root, "inputs", "sub"), { recursive: true });
  await writeFile(join(root, "inputs", "样本.tif"), "raster");
  await writeFile(join(outside, "secret.tif"), "secret");
  await symlink(join(outside, "secret.tif"), join(root, "inputs", "link.tif"));

  // 删除合法的 inputs/ 上传文件并触发变更通知
  const ok = await routes.request("/api/projects/p/files/inputs/" + encodeURIComponent("样本.tif"), {
    method: "DELETE",
  });
  expect(ok.status).toBe(204);
  expect(changed).toHaveBeenCalledWith("p", { customType: "rspi-files", data: { paths: ["inputs/样本.tif"] } });
  expect(await readdir(join(root, "inputs"))).not.toContain("样本.tif");

  // 拒绝删除目录、符号链接、项目根目录文件与路径穿越
  expect((await routes.request("/api/projects/p/files/inputs/sub", { method: "DELETE" })).status).toBe(409);
  expect((await routes.request("/api/projects/p/files/inputs/link.tif", { method: "DELETE" })).status).toBe(403);
  expect((await routes.request("/api/projects/p/files/r.tif", { method: "DELETE" })).status).toBe(403);
  expect([400, 403]).toContain((await routes.request("/api/projects/p/files/inputs/../r.tif", { method: "DELETE" })).status);
  expect([400, 403]).toContain((await routes.request("/api/projects/p/files/inputs/%2e%2e/r.tif", { method: "DELETE" })).status);
  expect((await routes.request("/api/projects/p/files/inputs/bad%00name", { method: "DELETE" })).status).toBe(400);
  expect(await readFile(join(outside, "secret.tif"), "utf8")).toBe("secret");
  expect(await readFile(join(root, "r.tif"), "utf8")).toBe("0123456789");
});

it("truncates long multibyte filenames by UTF-8 bytes on ?rename=true and maps ENAMETOOLONG to 400", async () => {
  const longStem = "图".repeat(83); // 249 UTF-8 bytes
  const filename = `${longStem}.tif`; // 253 UTF-8 bytes <= 255
  const first = await upload(filename, "first-bytes");
  expect(first.status).toBe(201);
  expect(await first.json()).toEqual({ path: `inputs/${filename}` });

  const body = new FormData();
  body.append("file", new Blob(["second-bytes"]), filename);
  const renamed = await app().request("/api/projects/p/uploads?rename=true", { method: "POST", body });
  expect(renamed.status).toBe(201);
  const result = await renamed.json() as { path: string };
  expect(result.path.startsWith("inputs/")).toBe(true);
  const renamedName = basename(result.path);
  expect(Buffer.byteLength(renamedName)).toBeLessThanOrEqual(255);
  expect(renamedName).not.toContain("\uFFFD");
  expect(renamedName).toMatch(/-2\.tif$/);
  expect(await readFile(join(root, "inputs", filename), "utf8")).toBe("first-bytes");
  expect(await readFile(join(root, result.path), "utf8")).toBe("second-bytes");

  const err = Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" });
  expect(() => fileError(err)).toThrow(HTTPException);
  try {
    fileError(err);
  } catch (caught) {
    expect((caught as HTTPException).status).toBe(400);
  }
});

it("blocks DELETE through an external symlinked intermediate directory under inputs/ and validates edge cases", async () => {
  const routes = app();
  expect((await routes.request("/api/projects/p/files/inputs/missing.tif", { method: "DELETE" })).status).toBe(404);

  await mkdir(join(root, "inputs"), { recursive: true });
  await mkdir(join(outside, "sub"), { recursive: true });
  await writeFile(join(outside, "sub", "real.tif"), "outside-real");
  await symlink(join(outside, "sub"), join(root, "inputs", "sub"));

  expect((await routes.request("/api/projects/p/files/inputs/sub/real.tif", { method: "DELETE" })).status).toBe(403);
  expect(await readFile(join(outside, "sub", "real.tif"), "utf8")).toBe("outside-real");
  expect([400, 403, 409]).toContain(
    (await routes.request("/api/projects/p/files/inputs/", { method: "DELETE" })).status,
  );
});

it("handles concurrent ?rename=true, maxAttempts exhaustion, invalid Ranges, HEAD Range, and HTML attachment", async () => {
  const renameUpload = (content: string, name = "concurrent.tif") => {
    const body = new FormData();
    body.append("file", new Blob([content]), name);
    return app().request("/api/projects/p/uploads?rename=true", { method: "POST", body });
  };

  const [r1, r2] = await Promise.all([renameUpload("one"), renameUpload("two")]);
  expect([r1.status, r2.status]).toEqual([201, 201]);
  const [p1, p2] = await Promise.all([r1.json() as Promise<{ path: string }>, r2.json() as Promise<{ path: string }>]);
  expect(new Set([p1.path, p2.path])).toEqual(new Set(["inputs/concurrent.tif", "inputs/concurrent-2.tif"]));

  // Fill remaining 3..99 slots so next ?rename=true exhausts maxAttempts=99 -> 409
  await writeFile(join(root, "inputs", "full.tif"), "1");
  await Promise.all(
    Array.from({ length: 98 }, (_, i) => writeFile(join(root, "inputs", `full-${i + 2}.tif`), String(i + 2))),
  );
  expect((await renameUpload("overflow", "full.tif")).status).toBe(409);

  for (const badRange of ["bytes=-0", "bytes=5-2", "bytes=0-1,3-4"]) {
    expect((await app().request("/api/files/p/r.tif", { headers: { Range: badRange } })).status).toBe(416);
  }
  const headRange = await app().request("/api/files/p/r.tif", {
    method: "HEAD",
    headers: { Range: "bytes=2-4" },
  });
  expect(headRange.status).toBe(206);
  expect(headRange.headers.get("Content-Range")).toBe("bytes 2-4/10");
  expect(headRange.headers.get("Content-Length")).toBe("3");
  expect(await headRange.text()).toBe("");

  await writeFile(join(root, "report.html"), "<script>alert(1)</script>");
  const html = await app().request("/api/files/p/report.html");
  expect(html.status).toBe(200);
  expect(html.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(html.headers.get("Content-Disposition")).toMatch(/^attachment;/);
  await html.arrayBuffer();
});

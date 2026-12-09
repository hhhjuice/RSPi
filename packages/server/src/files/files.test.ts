import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureProjectDirectory, fileError, resolveAllowedFile } from "./paths.js";
import { fileRoutes } from "./routes.js";

let temp: string, root: string, data: string, outside: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "rspi-files-"));
  [root, data, outside] = ["project", "data", "outside"].map((n) => join(temp, n));
  await Promise.all([root, data, outside].map((d) => mkdir(d)));
  await writeFile(join(root, "r.tif"), "0123456789");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const app = (changed?: ReturnType<typeof vi.fn>) => fileRoutes(async () => ({ id: "p", name: "project", rootPath: root }), [data], changed as never);
const upload = (filename: string, content: string, query = "") => {
  const body = new FormData(); body.append("file", new Blob([content]), filename);
  return app().request(`/api/projects/p/uploads${query}`, { method: "POST", body });
};

it("notifies uploads/memory edits, resolves roots, blocks traversal/symlinks, and creates safe dirs", async () => {
  const changed = vi.fn(), routes = app(changed);
  const f = new FormData(); f.append("file", new File(["pixels"], "scene.tif"));
  expect((await routes.request("/api/projects/p/uploads", { method: "POST", body: f })).status).toBe(201);
  expect(changed).toHaveBeenCalledWith("p", { customType: "rspi-files", data: { paths: ["inputs/scene.tif"] } });
  expect((await routes.request("/api/projects/p/memory/project.md", { method: "PUT", body: JSON.stringify({ content: "标定完成" }) })).status).toBe(200);
  expect(changed).toHaveBeenCalledWith("p", { customType: "rspi-memory", data: { path: "project.md" } });

  await writeFile(join(data, "外 %23.tif"), "external-data"); await writeFile(join(outside, "x"), "private"); await symlink(outside, join(root, "escape"));
  const allowed = join(data, "外 %23.tif");
  expect(await resolveAllowedFile(root, allowed, [data])).toBe(await realpath(allowed));
  expect(await (await routes.request("/api/files/p/" + encodeURIComponent(allowed))).text()).toBe("external-data");
  for (const p of ["escape/x", "escape/../r.tif", "../outside/x", "bad\0name"]) {
    await expect(resolveAllowedFile(root, p, [data])).rejects.toMatchObject({ status: expect.any(Number) });
    expect([400, 403]).toContain((await routes.request("/api/files/p/" + encodeURIComponent(p))).status);
  }
  const can = await realpath(root);
  expect(await ensureProjectDirectory(root, ".pi/sessions")).toBe(join(can, ".pi", "sessions"));
  expect(await ensureProjectDirectory(root, ".pi\\rspi/memory")).toBe(join(can, ".pi", "rspi", "memory"));
  await symlink(outside, join(root, "unsafe"));
  await expect(ensureProjectDirectory(root, "unsafe/sub/dir")).rejects.toMatchObject({ status: 403 });
  expect(await readdir(outside)).toEqual(["x"]);
});

it("lists project tree one level at a time and manages Markdown memory", async () => {
  await mkdir(join(root, "inputs")); await writeFile(join(root, "inputs", "样本.tif"), "raster");
  const r = app();
  expect(await (await r.request("/api/projects/p/tree")).json()).toEqual({ path: ".", entries: [{ name: "inputs", path: "inputs", type: "directory" }, { name: "r.tif", path: "r.tif", type: "file" }] });
  expect(await (await r.request("/api/projects/p/tree?path=inputs")).json()).toEqual({ path: "inputs", entries: [{ name: "样本.tif", path: "inputs/样本.tif", type: "file" }] });
  expect((await r.request("/api/projects/p/tree?path=r.tif")).status).toBe(404);

  const memUrl = "/api/projects/p/memory/project.md";
  const putMem = (content: unknown) => r.request(memUrl, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }) });
  expect(await (await r.request(memUrl)).json()).toEqual({ file: "project.md", content: "" });
  expect(await (await putMem("# 初始记录\n")).json()).toEqual({ file: "project.md", content: "# 初始记录\n" });
  expect(await readFile(join(root, ".pi/rspi/memory/project.md"), "utf8")).toBe("# 初始记录\n");
  expect((await putMem(null)).status).toBe(400);
  expect((await putMem("")).status).toBe(200);
  expect(await (await r.request(memUrl)).json()).toEqual({ file: "project.md", content: "" });
  expect((await r.request("/api/projects/p/memory/user.md")).status).toBe(404);
});

it.each([["bytes=2-4", "234", "bytes 2-4/10"], ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=8-", "89", "bytes 8-9/10"], ["bytes=0-99999", "0123456789", "bytes 0-9/10"]])(
  "serves %s from COG with range metadata", async (range, bytes, contentRange) => {
    const res = await app().request("/api/files/p/r.tif", { headers: { Range: range } });
    expect(res.status).toBe(206); expect(res.headers.get("Content-Range")).toBe(contentRange);
    expect(res.headers.get("Content-Length")).toBe(String(bytes.length)); expect(res.headers.get("Content-Type")).toBe("image/tiff");
    expect(await res.text()).toBe(bytes);
  },
);

it("handles HEAD, empty files, 416 ranges, and sandboxed attachments for active/download files", async () => {
  const r = app();
  const head = await r.request("/api/files/p/r.tif", { method: "HEAD" });
  expect(head.headers.get("Content-Length")).toBe("10"); expect(await head.text()).toBe("");
  const headRange = await r.request("/api/files/p/r.tif", { method: "HEAD", headers: { Range: "bytes=2-4" } });
  expect(headRange.status).toBe(206); expect(headRange.headers.get("Content-Range")).toBe("bytes 2-4/10"); expect(await headRange.text()).toBe("");
  for (const bad of ["bytes=10-", "bytes=-0", "bytes=5-2", "bytes=0-1,3-4"]) expect((await r.request("/api/files/p/r.tif", { headers: { Range: bad } })).status).toBe(416);
  await writeFile(join(root, "empty"), "");
  expect((await r.request("/api/files/p/empty")).headers.get("Content-Length")).toBe("0");
  expect((await r.request("/api/files/p/empty", { headers: { Range: "bytes=-1" } })).status).toBe(416);

  await writeFile(join(root, "标记.svg"), "<svg/>"); await writeFile(join(root, "report.html"), "<script>1</script>");
  for (const p of [encodeURIComponent("标记.svg"), "report.html", "r.tif?download=1"]) {
    const res = await r.request("/api/files/p/" + p);
    expect(res.status).toBe(200); expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff"); expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    await res.arrayBuffer();
  }
});

it("handles atomic uploads, ?rename=true (UTF-8 truncation, concurrency, maxAttempts), streaming, and unsafe/multi rejections", async () => {
  expect(await (await upload("样本.tif", "raster")).json()).toEqual({ path: "inputs/样本.tif" });
  expect((await upload("样本.tif", "another")).status).toBe(409);
  expect(await (await upload("样本.tif", "second", "?rename=true")).json()).toEqual({ path: "inputs/样本-2.tif" });
  expect(await readFile(join(root, "inputs", "样本.tif"), "utf8")).toBe("raster");
  expect(await readFile(join(root, "inputs", "样本-2.tif"), "utf8")).toBe("second");

  const longFile = `${"图".repeat(83)}.tif`;
  expect((await upload(longFile, "a")).status).toBe(201);
  const ren = await (await upload(longFile, "b", "?rename=true")).json() as { path: string };
  expect(Buffer.byteLength(basename(ren.path))).toBeLessThanOrEqual(255);
  expect(basename(ren.path)).not.toContain("\uFFFD"); expect(basename(ren.path)).toMatch(/-2\.tif$/);
  expect(() => fileError(Object.assign(new Error("long"), { code: "ENAMETOOLONG" }))).toThrow(HTTPException);

  const [a, b] = await Promise.all([upload("batch.tif", "A".repeat(1024 * 1024 + 13)), upload("batch.tif", "B".repeat(1024 * 1024 + 37))]);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  const [c1, c2] = await Promise.all([upload("conc.tif", "1", "?rename=true"), upload("conc.tif", "2", "?rename=true")]);
  expect([c1.status, c2.status]).toEqual([201, 201]);
  await writeFile(join(root, "inputs", "full.tif"), "1");
  await Promise.all(Array.from({ length: 98 }, (_, i) => writeFile(join(root, "inputs", `full-${i + 2}.tif`), "x")));
  expect((await upload("full.tif", "overflow", "?rename=true")).status).toBe(409);

  expect((await upload("../escape", "bad")).status).toBe(400);
  await symlink(join(outside, "target"), join(root, "inputs", "x"));
  expect([403, 409]).toContain((await upload("x", "bad")).status);
  const multi = new FormData(); multi.append("file", new Blob(["a"]), "m1"); multi.append("file", new Blob(["b"]), "m2");
  expect((await app().request("/api/projects/p/uploads", { method: "POST", body: multi })).status).toBe(400);
  expect((await app().request("/api/projects/p/uploads", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=part" }, body: '--part\r\nContent-Disposition: form-data; name="file"; filename="inc"\r\n\r\npartial' })).status).toBe(400);

  const stream = new TransformStream<Uint8Array, Uint8Array>(), w = stream.writable.getWriter();
  const pending = app().request("/api/projects/p/uploads", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=chunk" }, body: stream.readable, duplex: "half" });
  await w.write(Buffer.from('--chunk\r\nContent-Disposition: form-data; name="file"; filename="large.tif"\r\n\r\n'));
  await w.write(Buffer.alloc(256 * 1024, 42));
  try { await vi.waitFor(async () => expect((await readdir(join(root, "inputs"))).some((n) => n.startsWith(".upload-"))).toBe(true)); }
  finally { await w.write(Buffer.from("\r\n--chunk--\r\n")); await w.close(); }
  expect((await pending).status).toBe(201); expect((await stat(join(root, "inputs", "large.tif"))).size).toBe(256 * 1024);

  await rm(join(root, "inputs"), { recursive: true, force: true }); await symlink(outside, join(root, "inputs"));
  expect((await upload("esc.tif", "bad")).status).toBe(403); expect(await readdir(outside)).toEqual([]);
});

it("deletes files strictly inside inputs/ and blocks symlinks, directories, traversal, and intermediate symlinked dirs", async () => {
  const changed = vi.fn(), routes = app(changed);
  await mkdir(join(root, "inputs", "sub"), { recursive: true }); await mkdir(join(outside, "sub"), { recursive: true });
  await writeFile(join(root, "inputs", "样本.tif"), "raster");
  await writeFile(join(outside, "secret.tif"), "secret"); await writeFile(join(outside, "sub", "real.tif"), "outside-real");
  await symlink(join(outside, "secret.tif"), join(root, "inputs", "link.tif"));
  await symlink(join(outside, "sub"), join(root, "inputs", "extsub"));

  expect((await routes.request("/api/projects/p/files/inputs/" + encodeURIComponent("样本.tif"), { method: "DELETE" })).status).toBe(204);
  expect(changed).toHaveBeenCalledWith("p", { customType: "rspi-files", data: { paths: ["inputs/样本.tif"] } });
  for (const [p, expected] of [
    ["inputs/missing.tif", [404]], ["inputs/sub", [409]], ["inputs/link.tif", [403]], ["inputs/extsub/real.tif", [403]],
    ["r.tif", [403]], ["inputs/../r.tif", [400, 403]], ["inputs/%2e%2e/r.tif", [400, 403]], ["inputs/bad%00name", [400]], ["inputs/", [400, 403, 409]],
  ] as const) expect(expected, p).toContain((await routes.request("/api/projects/p/files/" + p, { method: "DELETE" })).status);
  expect(await readFile(join(outside, "secret.tif"), "utf8")).toBe("secret");
  expect(await readFile(join(outside, "sub", "real.tif"), "utf8")).toBe("outside-real");
  expect(await readFile(join(root, "r.tif"), "utf8")).toBe("0123456789");
});

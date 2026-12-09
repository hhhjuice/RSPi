import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, posix, relative, sep } from "node:path";
import { DefaultPackageManager, parseFrontmatter, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { WorkspaceChange } from "@rspi/protocol";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ensureProjectDirectory, fileError, insideDir, resolveAllowedFile } from "../files/paths.js";
import { runMultipart } from "../files/upload.js";
import { atomicWriteText, createScopeHelper, existingProjectPath, isObject, jsonObject, removeFileLocked, stampPaths, updateJson, withFileLock } from "./json-store.js";

export interface SkillRoutesOptions {
  notify?: (change: WorkspaceChange, projectId?: string) => void;
  onConfigChanged?: (section: "models" | "agents" | "mcp" | "skills", projectId?: string) => void;
  agentDir: string; cwd: string;
  resolveProject?: (projectId: string) => Promise<{ rootPath: string; trusted?: boolean }>;
  projectTrusted?: (rootPath: string) => boolean;
}
export type SkillScope = "global" | "project";
export type SkillOrigin = "managed" | "agents" | "package";
export interface SkillItem { id: string; name: string; description: string; scope: SkillScope; origin: SkillOrigin; enabled: boolean; disableModelInvocation: boolean; editable: boolean; deletable: boolean; toggleable: boolean; fileCount: number; shadowedByProject: boolean }
export interface SkillDetail extends SkillItem { content: string }
interface DiscoveredSkill { item: SkillItem; filePath: string; baseDir: string; isSkillDir: boolean; skillRoot: string }

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/, MAX_CONTENT = 512 * 1024, MAX_FILES = 100, MAX_BYTES = 10 * 1024 * 1024;
const IGNORED = new Set([".ds_store", "thumbs.db", "desktop.ini"]), YAML_KW = new Set(["true", "false", "null", "~", "yes", "no", "on", "off"]);
const toPosix = (v: string) => v.split(sep).join("/");
const normPat = (p: string) => toPosix(p.startsWith("./") || p.startsWith(".\\") ? p.slice(2) : p).replace(/\/+$/, "");
const makeId = (scope: SkillScope, fp: string) => createHash("sha256").update(`${scope}:${toPosix(fp)}`).digest("hex").slice(0, 16);
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-").slice(0, 64).replace(/-+$/g, "");
const bad = (message: string): never => { throw new HTTPException(400, { message }); };
const validateName = (raw: unknown) => (typeof raw === "string" && raw.trim().length > 0 && raw.trim().length <= 64 && NAME_RE.test(raw.trim()) ? raw.trim() : bad("技能名称仅支持小写字母、数字与单个连字符（不超过 64 字符）"));
const validateDesc = (raw: unknown) => (typeof raw === "string" && raw.trim() && raw.trim().length <= 1024 ? raw.trim() : bad("技能描述不能为空且不能超过 1024 字符"));
const validateContent = (raw: unknown) => (typeof raw === "string" && Buffer.byteLength(raw, "utf8") <= MAX_CONTENT ? raw.replace(/\r\n/g, "\n") : bad("技能指令正文无效或过长"));
const parseFm = (raw: string, errMsg: string) => { try { const r = parseFrontmatter<Record<string, unknown>>(raw); return { fm: isObject(r.frontmatter) ? r.frontmatter : {}, body: r.body }; } catch { return bad(errMsg); } };

function yamlVal(v: unknown, indent = 0): string {
  if (v == null) return "null";
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v === "string") {
    const n = v.replace(/\r\n?/g, "\n");
    return n && n === n.trim() && !n.includes("\n") && !YAML_KW.has(n.toLowerCase()) && /^[a-zA-Z0-9._/@* -]+$/.test(n) && !/^[-?:,[\]{}#&*!|>'"%@`]/.test(n) ? n : JSON.stringify(n);
  }
  const pad = " ".repeat(indent + 2);
  if (Array.isArray(v)) return !v.length ? "[]" : v.every((x) => typeof x !== "object" || x === null) ? `[${v.map((x) => yamlVal(x)).join(", ")}]` : `\n${v.map((x) => `${pad}- ${yamlVal(x, indent + 2)}`).join("\n")}`;
  if (isObject(v)) { const e = Object.entries(v).filter(([, x]) => x !== undefined); return e.length ? `\n${e.map(([k, x]) => `${pad}${k}: ${yamlVal(x, indent + 2)}`).join("\n")}` : "{}"; }
  return JSON.stringify(String(v));
}

function serializeSkillMd(i: { name: string; description: string; disableModelInvocation?: boolean; content: string; extra?: Record<string, unknown> }) {
  const lines = ["---", `name: ${i.name}`, `description: ${yamlVal(i.description)}`, ...(i.disableModelInvocation ? ["disable-model-invocation: true"] : [])];
  for (const [k, v] of Object.entries(i.extra ?? {})) if (!["name", "description", "disable-model-invocation"].includes(k) && v !== undefined && /^[a-zA-Z0-9_-]+$/.test(k)) lines.push(`${k}: ${yamlVal(v)}`);
  const body = i.content.replace(/\r\n/g, "\n").trim();
  return [...lines, "---", ...(body ? [body] : []), ""].join("\n");
}

async function countFiles(dir: string, limit = 500) {
  let n = 0;
  const walk = async (cur: string) => {
    for (const e of await readdir(cur, { withFileTypes: true }).catch(() => [])) {
      if (n >= limit) return;
      if (!e.name.startsWith(".") && e.name !== "node_modules") { if (e.isDirectory()) await walk(join(cur, e.name)); else if (e.isFile()) n++; }
    }
  };
  await walk(dir); return n;
}

async function parseImport(request: Request): Promise<{ scope: SkillScope; projectId?: string; overwrite: boolean; files: Array<{ path: string; data: Buffer }> }> {
  let scope: SkillScope = "global", projectId: string | undefined, overwrite = false, total = 0, failure: HTTPException | undefined;
  const paths: string[] = [], uploaded: Array<{ filename: string; data: Buffer }> = [];
  await runMultipart(request, { files: MAX_FILES + 20, fields: MAX_FILES + 30, fileSize: MAX_BYTES }, (p) => {
    p.on("field", (f, v) => {
      if (f === "scope") { if (v === "project" || v === "global") scope = v; else failure ??= new HTTPException(400, { message: "无效的导入作用域" }); }
      else if (f === "projectId" && v.trim()) projectId = v.trim();
      else if (f === "overwrite") overwrite = v === "true" || v === "1";
      else if (f === "paths" || f === "paths[]") paths.push(v);
    });
    p.on("filesLimit", () => { failure ??= new HTTPException(400, { message: `导入文件数超过上限（最多 ${MAX_FILES} 个）` }); });
    p.on("file", (f, s, info) => {
      if (!["files", "files[]", "file"].includes(f)) { s.resume(); return; }
      const chunks: Buffer[] = []; let trunc = false;
      s.on("limit", () => { trunc = true; failure ??= new HTTPException(400, { message: "导入技能总大小超过 10MB 上限" }); });
      s.on("data", (c: Buffer) => { total += c.length; if (total > MAX_BYTES) failure ??= new HTTPException(400, { message: "导入技能总大小超过 10MB 上限" }); else chunks.push(c); });
      s.on("end", () => { if (!trunc && !failure) uploaded.push({ filename: info.filename || "", data: Buffer.concat(chunks) }); });
      s.on("error", () => { failure ??= new HTTPException(400, { message: "读取导入文件失败" }); });
    });
    return { getFailure: () => failure };
  }, { type: "请使用表单文件方式导入技能", boundary: "导入请求格式无效", incomplete: "导入请求解析失败" });
  if (!uploaded.length) bad("请选择要导入的技能文件或文件夹");
  const files: Array<{ path: string; data: Buffer }> = [];
  for (let i = 0; i < uploaded.length; i++) {
    const raw = (paths[i] || uploaded[i].filename || "").replace(/\\/g, "/").trim(), segs = raw.split("/").filter(Boolean);
    if (!raw || raw.includes("\0") || raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || !segs.length || segs.some((s) => s === "." || s === ".." || /[\x00-\x1f\x7f]/.test(s) || Buffer.byteLength(s) > 255)) bad("导入文件路径包含非法片段");
    const base = segs.at(-1)!.toLowerCase();
    if (!IGNORED.has(base) && !base.startsWith("._") && !segs.some((s) => s === "__MACOSX" || s === ".git")) files.push({ path: segs.join("/"), data: uploaded[i].data });
  }
  if (!files.length || files.length > MAX_FILES) bad(files.length ? `导入文件数超过上限（最多 ${MAX_FILES} 个）` : "未在导入内容中找到有效技能文件");
  return { scope, projectId, overwrite, files };
}

export function skillRoutes(options: SkillRoutesOptions): Hono {
  const { agentDir, cwd } = options, { resolveProject, ensureTrustUnchanged, trustGuard } = createScopeHelper(options);
  const app = new Hono(), globalRoot = join(agentDir, "skills");
  const cache = new Map<string, { watch: string[]; stamp: string; list: DiscoveredSkill[] }>();
  const notify = (pid?: string) => { cache.clear(); options.notify?.({ customType: "rspi-settings", data: { section: "skills" } }, pid); options.onConfigChanged?.("skills", pid); };
  const optProject = async (pid?: string) => { if (!pid) return undefined; const p = await resolveProject(pid); ensureTrustUnchanged(p); return p; };

  async function discover(project?: { rootPath: string; trusted: boolean }): Promise<DiscoveredSkill[]> {
    const effCwd = project ? project.rootPath : cwd, effTrust = project ? project.trusted : false;
    if (project?.trusted && await existingProjectPath(project.rootPath, ".pi", true, "项目技能")) await existingProjectPath(project.rootPath, join(".pi", "skills"), true, "项目技能");
    const key = `${effCwd}\0${effTrust}`, hit = cache.get(key);
    if (hit && await stampPaths(hit.watch) === hit.stamp) return hit.list;
    const resolved = await new DefaultPackageManager({ cwd: effCwd, agentDir, settingsManager: SettingsManager.create(effCwd, agentDir, { projectTrusted: effTrust }) }).resolve();
    const canGlobal = await realpath(globalRoot).catch(() => globalRoot);
    const canProj = project ? await realpath(join(project.rootPath, ".pi", "skills")).catch(() => join(project.rootPath, ".pi", "skills")) : undefined;
    const raw: DiscoveredSkill[] = [];
    for (const r of resolved.skills) {
      const scope: SkillScope = r.metadata.scope === "project" ? "project" : "global";
      if (scope === "project" && !project?.trusted) continue;
      const cf = await realpath(r.path).catch(() => r.path), txt = await readFile(r.path, "utf8").catch(() => undefined);
      if (txt === undefined) continue;
      let fm: Record<string, unknown>;
      try { fm = parseFrontmatter<Record<string, unknown>>(txt).frontmatter ?? {}; } catch { continue; }
      const isSkillDir = basename(r.path) === "SKILL.md", skillRoot = isSkillDir ? dirname(r.path) : r.path;
      const origin: SkillOrigin = r.metadata.origin === "package" ? "package" : (scope === "global" && insideDir(canGlobal, cf)) || (scope === "project" && canProj !== undefined && insideDir(canProj, cf)) ? "managed" : "agents";
      const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : (isSkillDir ? basename(skillRoot) : basename(r.path, extname(r.path)));
      const description = typeof fm.description === "string" ? fm.description.trim() : "";
      if (!isSkillDir && !description) continue;
      raw.push({
        filePath: r.path, baseDir: r.metadata.baseDir ?? (scope === "project" && project ? join(project.rootPath, ".pi") : agentDir), isSkillDir, skillRoot,
        item: { id: makeId(scope, r.path), name, description, scope, origin, enabled: r.enabled, disableModelInvocation: fm["disable-model-invocation"] === true, editable: origin === "managed", deletable: origin === "managed", toggleable: origin !== "package", fileCount: isSkillDir ? await countFiles(skillRoot) : 1, shadowedByProject: false },
      });
    }
    const enabledProj = new Set(raw.filter((e) => e.item.scope === "project" && e.item.enabled).map((e) => e.item.name));
    const list = raw.map((e) => ({ ...e, item: { ...e.item, shadowedByProject: e.item.scope === "global" && enabledProj.has(e.item.name) } }))
      .sort((a, b) => (a.item.scope !== b.item.scope ? (a.item.scope === "project" ? -1 : 1) : a.item.name.localeCompare(b.item.name)));
    const watch = [globalRoot, join(agentDir, "settings.json"), join(homedir(), ".agents", "skills"), ...(project?.trusted ? [join(project.rootPath, ".pi", "skills"), join(project.rootPath, ".agents", "skills"), join(project.rootPath, ".pi", "settings.json")] : []), ...list.flatMap((e) => (e.isSkillDir ? [e.filePath, e.skillRoot] : [e.filePath]))];
    cache.set(key, { watch, stamp: await stampPaths(watch), list }); return list;
  }

  async function resolveWriteRoot(scope: SkillScope, pid: string | undefined, action: string) {
    const project = await optProject(pid);
    if (scope === "project") {
      if (!pid || !project) bad(`${action}需要指定项目`);
      if (!project!.trusted) throw new HTTPException(403, { message: `请先信任当前项目，再${action}` });
      return { project: project!, root: await ensureProjectDirectory(project!.rootPath, join(".pi", "skills")) };
    }
    await mkdir(globalRoot, { recursive: true, mode: 0o700 });
    return { project, root: await realpath(globalRoot).catch(fileError) };
  }

  async function findManaged(id: string, pid: string | undefined, action: "edit" | "delete") {
    const project = await optProject(pid), target = (await discover(project)).find((e) => e.item.id === id);
    if (!target) throw new HTTPException(404, { message: "找不到指定的技能" });
    const verb = action === "edit" ? "编辑" : "删除", isProj = target.item.scope === "project";
    if (!(action === "edit" ? target.item.editable : target.item.deletable)) throw new HTTPException(403, { message: `该技能来源不支持在此${verb}` });
    if (isProj && (!project || !pid || !project.trusted)) throw new HTTPException(403, { message: `请先信任当前项目，再${verb}项目技能` });
    const root = isProj ? await resolveAllowedFile(project!.rootPath, join(".pi", "skills")) : await realpath(globalRoot).catch(fileError);
    const checkPath = action === "edit" ? await resolveAllowedFile(isProj ? project!.rootPath : globalRoot, target.filePath) : await realpath(target.skillRoot).catch(fileError);
    if (!insideDir(root, checkPath)) throw new HTTPException(403, { message: "技能文件路径超出托管目录" });
    return { project, target, canonicalTarget: checkPath };
  }

  async function editSettings(target: DiscoveredSkill, project: { rootPath: string; trusted: boolean } | undefined, pid: string | undefined, create: boolean, mutate: (s: string[]) => string[]) {
    let sp: string | undefined, guard;
    if (target.item.scope === "project") {
      if (!project || !pid) { if (!create) return; bad("修改项目技能需要指定项目"); }
      if (!project!.trusted) throw new HTTPException(403, { message: "请先信任当前项目，再修改项目技能状态" });
      const ex = await existingProjectPath(project!.rootPath, join(".pi", "settings.json"), false, "项目技能");
      if (!ex && !create) return;
      sp = ex ?? join(await ensureProjectDirectory(project!.rootPath, ".pi"), "settings.json");
      if (ex) guard = trustGuard(pid!, project!, async (ref) => { if (await existingProjectPath(ref.rootPath, join(".pi", "settings.json"), false, "项目技能") !== ex) throw new HTTPException(409, { message: "项目配置已改变，请重试" }); });
    } else { sp = join(agentDir, "settings.json"); if (!create && !existsSync(sp)) return; }
    await updateJson<Record<string, unknown>>(sp, {}, (cur) => {
      if (!isObject(cur)) throw new HTTPException(409, { message: "技能配置文件必须是 JSON 对象" });
      const nextSkills = mutate(Array.isArray(cur.skills) ? cur.skills.filter((e): e is string => typeof e === "string") : []), next = { ...cur };
      if (nextSkills.length) next.skills = nextSkills; else delete next.skills;
      return next;
    }, guard);
  }

  app.get("/api/settings/skills", async (c) => { const p = await optProject(c.req.query("projectId")); return c.json({ skills: (await discover(p)).map((e) => e.item), canWriteProject: Boolean(p?.trusted) }); });
  app.get("/api/settings/skills/:id", async (c) => {
    const found = (await discover(await optProject(c.req.query("projectId")))).find((e) => e.item.id === c.req.param("id"));
    if (!found) throw new HTTPException(404, { message: "找不到指定的技能" });
    return c.json({ ...found.item, content: parseFrontmatter(await readFile(found.filePath, "utf8").catch(fileError)).body } satisfies SkillDetail);
  });
  app.put("/api/settings/skills/:id/enabled", async (c) => {
    const id = c.req.param("id"), body = await jsonObject(c);
    if (typeof body.enabled !== "boolean") bad("需要布尔类型的 enabled 状态");
    const pid = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined, project = await optProject(pid);
    const all = await discover(project), target = all.find((e) => e.item.id === id);
    if (!target) throw new HTTPException(404, { message: "找不到指定的技能" });
    if (!target.item.toggleable) bad("扩展包提供的技能无法在此单独启停");
    const fp = toPosix(target.filePath), pp = target.isSkillDir ? toPosix(dirname(target.filePath)) : undefined;
    const rel = toPosix(relative(target.baseDir, target.filePath)), prel = target.isSkillDir ? toPosix(relative(target.baseDir, dirname(target.filePath))) : undefined;
    const peers = all.filter((o) => o.item.scope === target.item.scope && o.filePath !== target.filePath && !o.item.enabled);
    await editSettings(target, project, pid, true, (existing) => {
      const next: string[] = [], preserve = new Set<string>();
      for (const pat of existing) {
        if (pat[0] === "+" || pat[0] === "-") {
          const norm = normPat(pat.slice(1));
          if (norm === fp || norm === pp) continue;
          if (body.enabled && pat[0] === "-" && (norm === rel || norm === prel)) {
            for (const o of peers) { const pr = toPosix(relative(o.baseDir, o.filePath)), ppr = o.isSkillDir ? toPosix(relative(o.baseDir, dirname(o.filePath))) : undefined; if (norm === pr || norm === ppr) preserve.add(toPosix(o.filePath)); }
            continue;
          }
        }
        next.push(pat);
      }
      for (const p of preserve) if (!next.includes(`-${p}`)) next.push(`-${p}`);
      if (!body.enabled) next.push(`-${fp}`); else if (next.some((p) => p.startsWith("!"))) next.push(`+${fp}`);
      return next;
    });
    notify(target.item.scope === "project" ? pid : undefined); return c.json({ id, enabled: body.enabled });
  });
  app.post("/api/settings/skills", async (c) => {
    const body = await jsonObject(c), name = validateName(body.name), description = validateDesc(body.description), content = validateContent(body.content ?? "");
    const scope: SkillScope = body.scope === "project" ? "project" : "global", pid = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined;
    const { project, root } = await resolveWriteRoot(scope, pid, "新建项目技能"), md = serializeSkillMd({ name, description, disableModelInvocation: body.disableModelInvocation === true, content });
    if (scope === "project") {
      if (await existingProjectPath(project!.rootPath, join(".pi", "skills", name), true, "项目技能") || await existingProjectPath(project!.rootPath, join(".pi", "skills", `${name}.md`), false, "项目技能")) throw new HTTPException(409, { message: `项目技能「${name}」已存在` });
      await atomicWriteText(join(await ensureProjectDirectory(project!.rootPath, join(".pi", "skills", name)), "SKILL.md"), md, trustGuard(pid!, project!, async (ref) => { if (await ensureProjectDirectory(ref.rootPath, join(".pi", "skills")) !== root) throw new HTTPException(409, { message: "项目技能目录已改变，请重试" }); }));
    } else {
      if (existsSync(join(root, name)) || existsSync(join(root, `${name}.md`))) throw new HTTPException(409, { message: `全局技能「${name}」已存在` });
      await atomicWriteText(join(root, name, "SKILL.md"), md);
    }
    notify(scope === "project" ? pid : undefined);
    const created = (await discover(project)).find((e) => e.item.scope === scope && e.item.name === name);
    return c.json(created?.item ?? { id: makeId(scope, join(root, name, "SKILL.md")), name, description, scope }, 201);
  });
  app.put("/api/settings/skills/:id", async (c) => {
    const id = c.req.param("id"), body = await jsonObject(c), description = validateDesc(body.description), content = validateContent(body.content ?? ""), disableModelInvocation = body.disableModelInvocation === true;
    const pid = typeof body.projectId === "string" && body.projectId ? body.projectId : undefined, { project, target } = await findManaged(id, pid, "edit");
    const { frontmatter: exFm } = parseFrontmatter<Record<string, unknown>>(await readFile(target.filePath, "utf8").catch(fileError));
    await atomicWriteText(target.filePath, serializeSkillMd({ name: target.item.name, description, disableModelInvocation, content, extra: isObject(exFm) ? exFm : undefined }),
      target.item.scope === "project" && project && pid ? trustGuard(pid, project, async (ref) => { if (!insideDir(await resolveAllowedFile(ref.rootPath, join(".pi", "skills")), await resolveAllowedFile(ref.rootPath, target.filePath))) throw new HTTPException(403, { message: "技能路径已改变" }); }) : undefined);
    notify(target.item.scope === "project" ? pid : undefined);
    return c.json({ ...((await discover(project)).find((e) => e.item.id === id)?.item ?? target.item), description, disableModelInvocation, content: content.trim() } satisfies SkillDetail);
  });
  app.delete("/api/settings/skills/:id", async (c) => {
    const id = c.req.param("id"), pid = c.req.query("projectId") || undefined, { project, target, canonicalTarget } = await findManaged(id, pid, "delete");
    if ((await lstat(target.skillRoot).catch(fileError)).isSymbolicLink()) throw new HTTPException(403, { message: "不支持删除符号链接技能" });
    await removeFileLocked(canonicalTarget, { recursive: target.isSkillDir, guard: project ? () => ensureTrustUnchanged(project) : undefined });
    const fp = toPosix(target.filePath), pp = target.isSkillDir ? toPosix(dirname(target.filePath)) : undefined;
    await editSettings(target, project, pid, false, (cur) => cur.filter((e) => (!e.startsWith("+") && !e.startsWith("-")) || (normPat(e.slice(1)) !== fp && normPat(e.slice(1)) !== pp))).catch(() => undefined);
    notify(target.item.scope === "project" ? pid : undefined); return c.body(null, 204);
  });
  app.post("/api/settings/skills/import", async (c) => {
    const parsed = await parseImport(c.req.raw), { project, root: managedRoot } = await resolveWriteRoot(parsed.scope, parsed.projectId, "导入项目技能");
    const isSingle = parsed.files.length === 1 && !parsed.files[0].path.includes("/") && parsed.files[0].path.toLowerCase().endsWith(".md");
    let skillName: string, stageFiles: Array<{ relPath: string; data: Buffer }>;
    if (isSingle) {
      const raw = parsed.files[0].data.toString("utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_CONTENT) bad("技能文件内容过长");
      const { fm, body } = parseFm(raw, "技能文件前置配置解析失败");
      skillName = validateName(typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : slugify(basename(parsed.files[0].path, extname(parsed.files[0].path))));
      const firstLine = body.split(/\r?\n/).map((e) => e.replace(/^#+\s*/, "").trim()).find(Boolean);
      const description = typeof fm.description === "string" && fm.description.trim() ? validateDesc(fm.description) : (firstLine ? firstLine.slice(0, 200).trim() : skillName);
      stageFiles = [{ relPath: "SKILL.md", data: Buffer.from(serializeSkillMd({ name: skillName, description, disableModelInvocation: fm["disable-model-invocation"] === true, content: body, extra: fm }), "utf8") }];
    } else {
      const top = new Set(parsed.files.map((f) => f.path.split("/")[0])).size === 1 && parsed.files.every((f) => f.path.includes("/")) ? parsed.files[0].path.split("/")[0] : "";
      const stripped = parsed.files.map((f) => ({ relPath: top ? f.path.slice(top.length + 1) : f.path, data: f.data }));
      const doc = stripped.find((f) => f.relPath === "SKILL.md");
      if (!doc) bad("导入的技能文件夹根目录下必须包含 SKILL.md");
      const { fm } = parseFm(doc!.data.toString("utf8"), "SKILL.md 前置配置解析失败");
      skillName = validateName(typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : slugify(top));
      validateDesc(fm.description);
      const seen = new Set<string>(); stageFiles = [];
      for (const f of stripped) {
        const cleaned = posix.normalize(f.relPath);
        if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.startsWith("/")) bad("导入文件夹包含非法相对路径");
        if (!seen.has(cleaned)) { seen.add(cleaned); stageFiles.push({ relPath: cleaned, data: f.data }); }
      }
    }
    const destDir = join(managedRoot, skillName), singleConflict = join(managedRoot, `${skillName}.md`);
    await withFileLock(destDir, async () => {
      if (parsed.scope === "project" && project && parsed.projectId) {
        const ref = await resolveProject(parsed.projectId); ensureTrustUnchanged(ref);
        if (!ref.trusted || await ensureProjectDirectory(ref.rootPath, join(".pi", "skills")) !== managedRoot) throw new HTTPException(409, { message: "项目技能目录已改变，请重试" });
      }
      const destEx = existsSync(destDir), singleEx = existsSync(singleConflict);
      if ((destEx || singleEx) && !parsed.overwrite) throw new HTTPException(409, { message: `同名技能「${skillName}」已存在，请勾选覆盖同名技能后重试` });
      if (destEx) { const info = await lstat(destDir).catch(fileError); if (info.isSymbolicLink() || !info.isDirectory()) throw new HTTPException(403, { message: "目标技能路径无效" }); }
      const stageDir = join(managedRoot, `.import-${randomUUID()}`), backupDir = join(managedRoot, `.backup-${randomUUID()}`); let moved = false;
      try {
        await mkdir(stageDir, { recursive: true, mode: 0o700 });
        for (const f of stageFiles) {
          const target = join(stageDir, ...f.relPath.split("/"));
          if (!insideDir(stageDir, target)) bad("导入文件路径越界");
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, f.data, { flag: "wx", mode: 0o600 });
        }
        if (project) ensureTrustUnchanged(project);
        if (destEx) { await rename(destDir, backupDir); moved = true; }
        await rename(stageDir, destDir);
        if (moved) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        if (singleEx) { const si = await lstat(singleConflict).catch(() => undefined); if (si?.isFile() && !si.isSymbolicLink()) await rm(singleConflict, { force: true }).catch(() => undefined); }
      } catch (e) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        if (moved && !existsSync(destDir) && existsSync(backupDir)) await rename(backupDir, destDir).catch(() => undefined);
        throw e;
      }
    });
    notify(parsed.scope === "project" ? parsed.projectId : undefined);
    const imported = (await discover(project)).find((e) => e.item.scope === parsed.scope && e.item.name === skillName);
    return c.json(imported?.item ?? { id: makeId(parsed.scope, join(destDir, "SKILL.md")), name: skillName, scope: parsed.scope }, 201);
  });
  return app;
}

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsRoutes } from "./settings.js";

let rootDir: string, agentDir: string, projectDir: string, trusted: boolean, configChanges: Array<{ section: string; projectId?: string }>;
let app: ReturnType<typeof settingsRoutes>;
const req = (path: string, method = "GET", body?: unknown) =>
  app.request(path, { method, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
const importForm = (entries: Array<[string, string | Blob, string?]>) => {
  const f = new FormData();
  for (const [k, v, n] of entries) { if (n !== undefined && v instanceof Blob) f.append(k, v, n); else f.append(k, v); }
  return app.request("/api/settings/skills/import", { method: "POST", body: f });
};
const writeSkill = async (dir: string, md: string) => { await mkdir(dir, { recursive: true }); await writeFile(join(dir, "SKILL.md"), md); };
const piResolve = () => new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager: SettingsManager.create(projectDir, agentDir, { projectTrusted: true }) }).resolve();

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-skills-")));
  agentDir = join(rootDir, "agent"); projectDir = join(rootDir, "project"); trusted = true; configChanges = [];
  await mkdir(agentDir, { recursive: true }); await mkdir(join(projectDir, ".git"), { recursive: true }); await mkdir(join(projectDir, ".pi"), { recursive: true });
  app = settingsRoutes({
    agentDir, cwd: agentDir, cliPath: join(rootDir, "fixture.mjs"),
    resolveProject: async (id) => { if (id !== "p1") throw new HTTPException(404, { message: "项目不存在" }); return { rootPath: projectDir, trusted }; },
    projectTrusted: () => trusted, onConfigChanged: (section, projectId) => configChanges.push({ section, projectId }),
  });
});
afterEach(async () => { await rm(rootDir, { recursive: true, force: true }); });

describe("skills API", () => {
  it("discovers managed/.agents skills, toggles via Pi settings.json, and takes effect in DefaultPackageManager", async () => {
    await writeSkill(join(agentDir, "skills", "global-ndvi"), "---\nname: global-ndvi\ndescription: Global NDVI\n---\nCompute.\n");
    await writeSkill(join(projectDir, ".agents", "skills", "repo-lint"), "---\nname: repo-lint\ndescription: Repo lint\n---\nLint.\n");
    const listed = await (await req("/api/settings/skills?projectId=p1")).json() as { canWriteProject: boolean; skills: Array<Record<string, unknown>> };
    expect(listed.canWriteProject).toBe(true);
    const repo = listed.skills.find((s) => s.name === "repo-lint")!, glob = listed.skills.find((s) => s.name === "global-ndvi")!;
    expect(repo).toMatchObject({ scope: "project", origin: "agents", enabled: true, editable: false, deletable: false, toggleable: true });
    expect(glob).toMatchObject({ scope: "global", origin: "managed", enabled: true, editable: true, deletable: true, toggleable: true });

    expect((await req(`/api/settings/skills/${repo.id}/enabled`, "PUT", { enabled: false, projectId: "p1" })).status).toBe(200);
    const r1 = await piResolve();
    expect(r1.skills.find((s) => s.path.includes("repo-lint"))?.enabled).toBe(false);
    expect(r1.skills.find((s) => s.path.includes("global-ndvi"))?.enabled).toBe(true);

    expect((await req(`/api/settings/skills/${repo.id}/enabled`, "PUT", { enabled: true, projectId: "p1" })).status).toBe(200);
    expect((await piResolve()).skills.find((s) => s.path.includes("repo-lint"))?.enabled).toBe(true);
    expect(configChanges.filter((c) => c.section === "skills")).toHaveLength(2);
  });

  it("supports managed CRUD, preserves extra frontmatter, detects shadowing, and deletes cleanly", async () => {
    const g = await (await req("/api/settings/skills", "POST", { scope: "global", name: "flood-mapping", description: "Global", content: "# G\n1." })).json() as { id: string };
    const gf = join(agentDir, "skills", "flood-mapping", "SKILL.md");
    await writeFile(gf, "---\nname: flood-mapping\ndescription: Global\nlicense: MIT\n---\n# G\n1.\n");
    expect((await req(`/api/settings/skills/${g.id}`, "PUT", { description: "Updated", disableModelInvocation: true, content: "# U\n2." })).status).toBe(200);
    const disk = await readFile(gf, "utf8");
    expect(disk).toContain("license: MIT"); expect(disk).toContain("disable-model-invocation: true");

    const p = await (await req("/api/settings/skills", "POST", { scope: "project", projectId: "p1", name: "flood-mapping", description: "Proj", content: "# Project Flood" })).json() as { id: string };
    const list = (await (await req("/api/settings/skills?projectId=p1")).json() as { skills: Array<{ id: string; shadowedByProject: boolean }> }).skills;
    expect(list.find((s) => s.id === g.id)?.shadowedByProject).toBe(true);
    expect(list.find((s) => s.id === p.id)?.shadowedByProject).toBe(false);
    expect((await (await req(`/api/settings/skills/${p.id}?projectId=p1`)).json() as { content: string }).content).toContain("# Project Flood");
    expect((await req("/api/settings/skills", "POST", { scope: "global", name: "Bad_Name", description: "Bad", content: "x" })).status).toBe(400);

    expect((await req(`/api/settings/skills/${p.id}?projectId=p1`, "DELETE")).status).toBe(204);
    const after = (await (await req("/api/settings/skills?projectId=p1")).json() as { skills: Array<{ id: string; shadowedByProject: boolean }> }).skills;
    expect(after.find((s) => s.id === p.id)).toBeUndefined();
    expect(after.find((s) => s.id === g.id)?.shadowedByProject).toBe(false);
  });

  it("imports single .md and folders, enforces conflict/overwrite/traversal/trust/symlink guards", async () => {
    const s1 = await importForm([["scope", "project"], ["projectId", "p1"], ["paths", "Water Index.md"], ["files", new Blob(["# 计算水体指数\n检查波段。"]), "Water Index.md"]]);
    expect(s1.status).toBe(201); expect(await s1.json()).toMatchObject({ name: "water-index", scope: "project", description: "计算水体指数" });

    const f1 = await importForm([
      ["scope", "project"], ["projectId", "p1"],
      ["paths", "sar-change/SKILL.md"], ["files", new Blob(["---\nname: sar-change\ndescription: SAR change\n---\nVV/VH.\n"]), "SKILL.md"],
      ["paths", "sar-change/references/guide.md"], ["files", new Blob(["# Guide"]), "guide.md"],
      ["paths", "sar-change/.DS_Store"], ["files", new Blob(["junk"]), ".DS_Store"],
    ]);
    expect(f1.status).toBe(201); expect(await f1.json()).toMatchObject({ name: "sar-change", fileCount: 2 });

    const baseDup: Array<[string, string | Blob, string?]> = [["scope", "project"], ["projectId", "p1"], ["paths", "sar-change/SKILL.md"], ["files", new Blob(["---\nname: sar-change\ndescription: Updated SAR\n---\nNew.\n"]), "SKILL.md"]];
    expect((await importForm(baseDup)).status).toBe(409);
    const ow = await importForm([...baseDup, ["overwrite", "true"]]);
    expect(ow.status).toBe(201); expect(await ow.json()).toMatchObject({ name: "sar-change", description: "Updated SAR", fileCount: 1 });

    expect((await importForm([["scope", "project"], ["projectId", "p1"], ["paths", "../escape/SKILL.md"], ["files", new Blob(["---\nname: escape\ndescription: B\n---\nx"]), "SKILL.md"]])).status).toBe(400);
    expect((await importForm([["scope", "global"], ["paths", "bad/readme.md"], ["files", new Blob(["no"]), "readme.md"]])).status).toBe(400);
    trusted = false;
    expect((await importForm([["scope", "project"], ["projectId", "p1"], ["paths", "u.md"], ["files", new Blob(["# T"]), "u.md"]])).status).toBe(403);
    trusted = true;
    const outside = join(rootDir, "outside-skills"); await mkdir(outside, { recursive: true });
    await rm(join(projectDir, ".pi", "skills"), { recursive: true, force: true }); await symlink(outside, join(projectDir, ".pi", "skills"));
    expect((await req("/api/settings/skills?projectId=p1")).status).toBe(403);
  });

  it("handles global toggles, !* + preserveDisabledPeers, package read-only, untrusted isolation, and symlink delete 403", async () => {
    await writeSkill(join(agentDir, "skills", "global-helper"), "---\nname: global-helper\ndescription: G\n---\nB.\n");
    await writeSkill(join(projectDir, ".pi", "skills", "dup"), "---\nname: dup\ndescription: M\n---\nM.\n");
    await writeSkill(join(projectDir, ".agents", "skills", "dup"), "---\nname: dup\ndescription: A\n---\nA.\n");

    const list1 = (await (await req("/api/settings/skills?projectId=p1")).json() as { skills: Array<{ id: string; name: string }> }).skills;
    expect((await req(`/api/settings/skills/${list1.find((s) => s.name === "global-helper")!.id}/enabled`, "PUT", { enabled: false })).status).toBe(200);
    expect(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")).skills).toContain(`-${join(agentDir, "skills", "global-helper", "SKILL.md")}`);

    await writeFile(join(projectDir, ".pi", "settings.json"), JSON.stringify({ skills: ["!*", "-dup/SKILL.md"] }));
    const exList = (await (await req("/api/settings/skills?projectId=p1")).json() as { skills: Array<{ id: string; name: string; origin: string; enabled: boolean }> }).skills;
    const managedDup = exList.find((s) => s.name === "dup" && s.origin === "managed")!;
    expect(managedDup.enabled).toBe(false); expect(exList.find((s) => s.name === "dup" && s.origin === "agents")!.enabled).toBe(false);
    expect((await req(`/api/settings/skills/${managedDup.id}/enabled`, "PUT", { enabled: true, projectId: "p1" })).status).toBe(200);
    const resolved = await piResolve();
    expect(resolved.skills.find((s) => s.path.includes(join(".pi", "skills", "dup")))?.enabled).toBe(true);
    expect(resolved.skills.find((s) => s.path.includes(join(".agents", "skills", "dup")))?.enabled).toBe(false);

    const pkgDir = join(rootDir, "demo-pkg");
    await writeSkill(join(pkgDir, "skills", "pkg-skill"), "---\nname: pkg-skill\ndescription: Pkg\n---\nP.\n");
    await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "demo-pkg", pi: { skills: ["./skills"] } }));
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkgDir] }));
    const pkgSkill = ((await (await req("/api/settings/skills?projectId=p1")).json()) as { skills: Array<{ id: string; name: string; origin: string; editable: boolean; deletable: boolean; toggleable: boolean }> }).skills.find((s) => s.name === "pkg-skill")!;
    expect(pkgSkill).toMatchObject({ origin: "package", editable: false, deletable: false, toggleable: false });
    expect((await req(`/api/settings/skills/${pkgSkill.id}/enabled`, "PUT", { enabled: false })).status).toBe(400);
    expect((await req(`/api/settings/skills/${pkgSkill.id}`, "PUT", { description: "x", content: "y" })).status).toBe(403);
    expect((await req(`/api/settings/skills/${pkgSkill.id}`, "DELETE")).status).toBe(403);

    trusted = false;
    const uList = await (await req("/api/settings/skills?projectId=p1")).json() as { canWriteProject: boolean; skills: Array<{ scope: string }> };
    expect(uList.canWriteProject).toBe(false); expect(uList.skills.every((s) => s.scope !== "project")).toBe(true);
    expect((await req("/api/settings/skills", "POST", { name: "blocked", description: "d", content: "c", scope: "project", projectId: "p1" })).status).toBe(403);
    expect((await req(`/api/settings/skills/${managedDup.id}?projectId=p1`)).status).toBe(404);
    expect((await req(`/api/settings/skills/${managedDup.id}`, "PUT", { description: "d", content: "c", projectId: "p1" })).status).toBe(404);
    expect((await req(`/api/settings/skills/${managedDup.id}?projectId=p1`, "DELETE")).status).toBe(404);

    trusted = true;
    const ext = join(rootDir, "ext-skill"); await writeSkill(ext, "---\nname: sym-skill\ndescription: S\n---\nS.\n");
    await symlink(ext, join(agentDir, "skills", "sym-skill"));
    const sym = ((await (await req("/api/settings/skills")).json()) as { skills: Array<{ id: string; name: string }> }).skills.find((s) => s.name === "sym-skill")!;
    expect((await req(`/api/settings/skills/${sym.id}`, "DELETE")).status).toBe(403);
  });
});

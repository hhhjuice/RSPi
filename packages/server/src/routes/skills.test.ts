import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { WorkspaceChange } from "@rspi/protocol";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsRoutes } from "./settings.js";

let rootDir: string;
let agentDir: string;
let projectDir: string;
let cliPath: string;
let trusted: boolean;
let changes: Array<{ change: WorkspaceChange; projectId?: string }>;
let configChanges: Array<{ section: string; projectId?: string }>;
let app: ReturnType<typeof settingsRoutes>;

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(join(tmpdir(), "rspi-skills-")));
  agentDir = join(rootDir, "agent");
  projectDir = join(rootDir, "project");
  cliPath = join(rootDir, "fixture.mjs");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(projectDir, ".git"), { recursive: true });
  await mkdir(join(projectDir, ".pi"), { recursive: true });
  trusted = true;
  changes = [];
  configChanges = [];
  app = settingsRoutes({
    agentDir,
    cwd: agentDir,
    cliPath,
    resolveProject: async (id) => {
      if (id !== "p1") throw new HTTPException(404, { message: "项目不存在" });
      return { rootPath: projectDir, trusted };
    },
    projectTrusted: () => trusted,
    notify: (change, projectId) => changes.push({ change, projectId }),
    onConfigChanged: (section, projectId) => configChanges.push({ section, projectId }),
  });
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("skills API", () => {
  it("discovers managed and .agents skills, toggles via Pi settings.json, and takes effect in DefaultPackageManager", async () => {
    await mkdir(join(agentDir, "skills", "global-ndvi"), { recursive: true });
    await writeFile(
      join(agentDir, "skills", "global-ndvi", "SKILL.md"),
      "---\nname: global-ndvi\ndescription: Global NDVI workflow\n---\nCompute NDVI.\n",
    );
    await mkdir(join(projectDir, ".agents", "skills", "repo-lint"), { recursive: true });
    await writeFile(
      join(projectDir, ".agents", "skills", "repo-lint", "SKILL.md"),
      "---\nname: repo-lint\ndescription: Repo lint helper\n---\nRun lint checks.\n",
    );

    const listRes = await app.request("/api/settings/skills?projectId=p1");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      canWriteProject: boolean;
      skills: Array<{ id: string; name: string; scope: string; origin: string; enabled: boolean; editable: boolean; deletable: boolean; toggleable: boolean }>;
    };
    expect(listed.canWriteProject).toBe(true);
    const repoSkill = listed.skills.find((s) => s.name === "repo-lint")!;
    const globalSkill = listed.skills.find((s) => s.name === "global-ndvi")!;
    expect(repoSkill).toMatchObject({ scope: "project", origin: "agents", enabled: true, editable: false, deletable: false, toggleable: true });
    expect(globalSkill).toMatchObject({ scope: "global", origin: "managed", enabled: true, editable: true, deletable: true, toggleable: true });

    // Disable project .agents skill and verify Pi's DefaultPackageManager actually sees enabled=false
    const disableRes = await app.request(`/api/settings/skills/${repoSkill.id}/enabled`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false, projectId: "p1" }),
    });
    expect(disableRes.status).toBe(200);

    const sm = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
    const pm = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager: sm });
    const resolvedDisabled = await pm.resolve();
    const piRepoDisabled = resolvedDisabled.skills.find((s) => s.path.includes("repo-lint"));
    const piGlobalStillEnabled = resolvedDisabled.skills.find((s) => s.path.includes("global-ndvi"));
    expect(piRepoDisabled?.enabled).toBe(false);
    expect(piGlobalStillEnabled?.enabled).toBe(true);

    // Re-enable project skill
    const enableRes = await app.request(`/api/settings/skills/${repoSkill.id}/enabled`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, projectId: "p1" }),
    });
    expect(enableRes.status).toBe(200);

    const sm2 = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
    const pm2 = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager: sm2 });
    const resolvedEnabled = await pm2.resolve();
    expect(resolvedEnabled.skills.find((s) => s.path.includes("repo-lint"))?.enabled).toBe(true);
    expect(configChanges.filter((c) => c.section === "skills")).toHaveLength(2);
  });

  it("supports creating, reading, updating (preserving extra frontmatter), shadowing detection, and deleting managed skills", async () => {
    // Create global skill
    const createGlobal = await app.request("/api/settings/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "global",
        name: "flood-mapping",
        description: "Global flood mapping workflow",
        disableModelInvocation: false,
        content: "# Global Flood\nStep 1.",
      }),
    });
    expect(createGlobal.status).toBe(201);
    const globalItem = (await createGlobal.json()) as { id: string };

    // Add unknown frontmatter field directly on disk to verify preservation on PUT
    const globalFile = join(agentDir, "skills", "flood-mapping", "SKILL.md");
    await writeFile(
      globalFile,
      "---\nname: flood-mapping\ndescription: Global flood mapping workflow\nlicense: MIT\n---\n# Global Flood\nStep 1.\n",
    );

    const updateRes = await app.request(`/api/settings/skills/${globalItem.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "Updated flood mapping",
        disableModelInvocation: true,
        content: "# Updated\nStep 2.",
      }),
    });
    expect(updateRes.status).toBe(200);
    const updatedDisk = await readFile(globalFile, "utf8");
    expect(updatedDisk).toContain("license: MIT");
    expect(updatedDisk).toContain("disable-model-invocation: true");

    // Create same-named project skill -> global becomes shadowedByProject
    const createProject = await app.request("/api/settings/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "project",
        projectId: "p1",
        name: "flood-mapping",
        description: "Project flood workflow",
        content: "# Project Flood",
      }),
    });
    expect(createProject.status).toBe(201);
    const projectItem = (await createProject.json()) as { id: string };

    const list = (await (await app.request("/api/settings/skills?projectId=p1")).json()) as {
      skills: Array<{ id: string; shadowedByProject: boolean }>;
    };
    expect(list.skills.find((s) => s.id === globalItem.id)?.shadowedByProject).toBe(true);
    expect(list.skills.find((s) => s.id === projectItem.id)?.shadowedByProject).toBe(false);

    // Detail endpoint returns body content
    const detail = (await (await app.request(`/api/settings/skills/${projectItem.id}?projectId=p1`)).json()) as {
      content: string;
    };
    expect(detail.content).toContain("# Project Flood");

    // Invalid name rejected
    const badName = await app.request("/api/settings/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "global", name: "Bad_Name", description: "Bad", content: "x" }),
    });
    expect(badName.status).toBe(400);

    // Delete project skill cleans up directory
    expect((await app.request(`/api/settings/skills/${projectItem.id}?projectId=p1`, { method: "DELETE" })).status).toBe(204);
    const afterDelete = (await (await app.request("/api/settings/skills?projectId=p1")).json()) as {
      skills: Array<{ id: string; shadowedByProject: boolean }>;
    };
    expect(afterDelete.skills.find((s) => s.id === projectItem.id)).toBeUndefined();
    expect(afterDelete.skills.find((s) => s.id === globalItem.id)?.shadowedByProject).toBe(false);
  });

  it("imports single markdown file and skill folder, enforces conflict/overwrite and rejects traversal", async () => {
    // 1. Single markdown file without frontmatter -> derives name and description
    const singleForm = new FormData();
    singleForm.append("scope", "project");
    singleForm.append("projectId", "p1");
    singleForm.append("paths", "Water Index.md");
    singleForm.append("files", new Blob(["# 计算水体指数\n先检查波段顺序。"], { type: "text/markdown" }), "Water Index.md");

    const singleRes = await app.request("/api/settings/skills/import", { method: "POST", body: singleForm });
    expect(singleRes.status).toBe(201);
    const singleSkill = await singleRes.json();
    expect(singleSkill).toMatchObject({ name: "water-index", scope: "project", description: "计算水体指数" });

    // 2. Folder import with companion reference file & ignored .DS_Store
    const folderForm = new FormData();
    folderForm.append("scope", "project");
    folderForm.append("projectId", "p1");
    folderForm.append("paths", "sar-change/SKILL.md");
    folderForm.append(
      "files",
      new Blob(["---\nname: sar-change\ndescription: SAR change detection\n---\nUse VV/VH ratio.\n"]),
      "SKILL.md",
    );
    folderForm.append("paths", "sar-change/references/guide.md");
    folderForm.append("files", new Blob(["# Reference Guide\nDetails."]), "guide.md");
    folderForm.append("paths", "sar-change/.DS_Store");
    folderForm.append("files", new Blob(["junk"]), ".DS_Store");

    const folderRes = await app.request("/api/settings/skills/import", { method: "POST", body: folderForm });
    expect(folderRes.status).toBe(201);
    expect(await folderRes.json()).toMatchObject({ name: "sar-change", fileCount: 2 });

    // Conflict without overwrite -> 409
    const conflictForm = new FormData();
    conflictForm.append("scope", "project");
    conflictForm.append("projectId", "p1");
    conflictForm.append("paths", "sar-change/SKILL.md");
    conflictForm.append(
      "files",
      new Blob(["---\nname: sar-change\ndescription: Updated SAR description\n---\nNew body.\n"]),
      "SKILL.md",
    );
    expect((await app.request("/api/settings/skills/import", { method: "POST", body: conflictForm })).status).toBe(409);

    // Overwrite=true replaces cleanly
    conflictForm.append("overwrite", "true");
    const overwriteRes = await app.request("/api/settings/skills/import", { method: "POST", body: conflictForm });
    expect(overwriteRes.status).toBe(201);
    expect(await overwriteRes.json()).toMatchObject({ name: "sar-change", description: "Updated SAR description", fileCount: 1 });

    // Traversal path -> 400
    const badPathForm = new FormData();
    badPathForm.append("scope", "project");
    badPathForm.append("projectId", "p1");
    badPathForm.append("paths", "../escape/SKILL.md");
    badPathForm.append("files", new Blob(["---\nname: escape\ndescription: Bad\n---\nNo"]), "SKILL.md");
    expect((await app.request("/api/settings/skills/import", { method: "POST", body: badPathForm })).status).toBe(400);

    // Untrusted project -> 403
    trusted = false;
    const untrustedForm = new FormData();
    untrustedForm.append("scope", "project");
    untrustedForm.append("projectId", "p1");
    untrustedForm.append("paths", "untrusted.md");
    untrustedForm.append("files", new Blob(["# Test"]), "untrusted.md");
    expect((await app.request("/api/settings/skills/import", { method: "POST", body: untrustedForm })).status).toBe(403);

    // Symlink escape on .pi/skills -> 403
    trusted = true;
    const outside = join(rootDir, "outside-skills");
    await mkdir(outside, { recursive: true });
    await rm(join(projectDir, ".pi", "skills"), { recursive: true, force: true });
    await symlink(outside, join(projectDir, ".pi", "skills"));
    expect((await app.request("/api/settings/skills?projectId=p1")).status).toBe(403);
  });
});

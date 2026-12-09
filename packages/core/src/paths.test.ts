import { closeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  canonicalTarget, childStepDir, getAgentDir, getProjectPaths, getTaskDir,
  openAssetFd, projectDirectory, resolveAssetFile, writeProjectFile,
} from "./paths.js";

afterEach(() => vi.unstubAllEnvs());

it("resolves agentDir, project paths, and validates task IDs", () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  expect(getAgentDir()).toBe(join(homedir(), ".rspi"));
  for (const [env, want] of [["/tmp/custom-agent", "/tmp/custom-agent"], ["~", homedir()], ["~/custom-rspi", join(homedir(), "custom-rspi")]] as const) {
    vi.stubEnv("PI_CODING_AGENT_DIR", env);
    expect(getAgentDir()).toBe(want);
  }
  expect(getProjectPaths("/project")).toMatchObject({ dbPath: "/project/.pi/rspi/index.db", sessionsDir: "/project/.pi/sessions", assetsDir: "/project/.pi/rspi/assets", memoryDir: "/project/.pi/rspi/memory" });
  for (const ok of ["20261126-101530-flood-extent", ".预览 v1", "study (draft)", "a+b@2"])
    expect(getTaskDir("/project", ok)).toBe(join("/project/outputs", ok));
  for (const bad of ["", ".", "..", "../escape", "two/parts", "two\\parts", "/root", "C:\\root", "a\0b"])
    expect(() => getTaskDir("/project", bad)).toThrow(/task|任务/i);
});

it("safely writes project files, enforces dataRoots/symlinks, opens asset FDs, and validates childStepDir", async () => {
  const base = await mkdtemp(join(tmpdir(), "rspi-paths-"));
  try {
    const [project, dataRoot, outside] = ["proj", "data", "outside"].map((d) => join(base, d));
    await Promise.all([project, dataRoot, outside].map((d) => mkdir(d, { recursive: true })));

    expect(projectDirectory(project, "outputs/t1")).toBe(join(await realpath(project), "outputs", "t1"));
    expect(() => projectDirectory(project, "../escape")).toThrow(/无效/);
    writeProjectFile(project, "outputs/t1/notes.txt", "hello");
    expect(await readFile(join(project, "outputs/t1/notes.txt"), "utf8")).toBe("hello");
    await mkdir(join(project, "outputs/t1/sub"));
    expect(() => writeProjectFile(project, "outputs/t1/sub", "bad")).toThrow(/无效的项目文件/);
    await writeFile(join(outside, "ext.txt"), "ext");
    await symlink(join(outside, "ext.txt"), join(project, "link.txt"));
    expect(() => writeProjectFile(project, "link.txt", "bad")).toThrow(/无效的项目文件/);
    await symlink(outside, join(project, "out-dir"));
    expect(() => projectDirectory(project, "out-dir/sub")).toThrow(/符号链接|越过/);

    const dataFile = join(dataRoot, "scene.tif");
    await writeFile(dataFile, "pixels");
    expect(resolveAssetFile(project, dataFile, [dataRoot])).toBe(await realpath(dataFile));
    expect(() => resolveAssetFile(project, join(outside, "ext.txt"), [dataRoot])).toThrow(/之外/);
    expect(() => resolveAssetFile(project, dataRoot, [dataRoot])).toThrow(/普通文件/);
    await symlink(join(outside, "missing.tif"), join(project, "dangling.tif"));
    expect(() => canonicalTarget(join(project, "dangling.tif"))).toThrow(/失效的符号链接/);
    closeSync(openAssetFd(project, dataFile, [dataRoot]));

    vi.stubEnv("RSPI_STEP_DIR", ""); expect(() => childStepDir(project)).toThrow(/缺少/);
    vi.stubEnv("RSPI_STEP_DIR", "../outside"); expect(() => childStepDir(project)).toThrow(/之外|无效/);
    vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
    expect(childStepDir(project)).toBe(join(await realpath(project), "outputs/t1/steps/s1"));
  } finally { await rm(base, { recursive: true, force: true }); }
});

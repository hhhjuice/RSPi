import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalTarget, childStepDir, openAssetFd, resolveAssetFile } from "./registry/paths.js";
import { getAgentDir, getProjectPaths, getTaskDir, projectDirectory, writeProjectFile } from "./paths.js";

afterEach(() => vi.unstubAllEnvs());
it("resolves the Pi directory from the environment or home", () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  expect(getAgentDir()).toBe(join(homedir(), ".rspi"));
  vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/custom-agent");
  expect(getAgentDir()).toBe("/tmp/custom-agent");
});
it("places project state and task outputs in their documented directories", () => {
  expect(getProjectPaths("/project")).toMatchObject({
    dbPath: "/project/.pi/rspi/index.db", sessionsDir: "/project/.pi/sessions",
    assetsDir: "/project/.pi/rspi/assets", memoryDir: "/project/.pi/rspi/memory"
  });
  expect(getTaskDir("/project", "20261126-101530-flood-extent")).toBe("/project/outputs/20261126-101530-flood-extent");
});
it.each(["", ".", "..", "../escape", "two/parts", "two\\parts", "/root", "C:\\root", "a\0b"])(
  "rejects an invalid task ID %j", (id) => expect(() => getTaskDir("/project", id)).toThrow(/task|任务/i)
);

it.each([".预览 v1", "study (draft)", "a+b@2"])("accepts a single task directory name %s", (id) => {
  expect(getTaskDir("/project", id)).toBe(join("/project/outputs", id));
});

it("expands ~ in getAgentDir, safely writes project files, resolves dataRoots, and validates childStepDir", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "~");
  expect(getAgentDir()).toBe(homedir());
  vi.stubEnv("PI_CODING_AGENT_DIR", "~/custom-rspi");
  expect(getAgentDir()).toBe(join(homedir(), "custom-rspi"));

  const base = await mkdtemp(join(tmpdir(), "rspi-paths-"));
  try {
    const project = join(base, "proj");
    const dataRoot = join(base, "data");
    const outside = join(base, "outside");
    await Promise.all([project, dataRoot, outside].map((d) => mkdir(d, { recursive: true })));

    // projectDirectory & writeProjectFile 安全写与拒绝目录/符号链接/越界
    const nestedDir = projectDirectory(project, "outputs/t1");
    expect(nestedDir).toBe(join(await realpath(project), "outputs", "t1"));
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

    // resolveAssetFile 放行工作区外 dataRoots 内普通文件，拒绝范围外与失效符号链接
    const dataFile = join(dataRoot, "scene.tif");
    await writeFile(dataFile, "pixels");
    expect(resolveAssetFile(project, dataFile, [dataRoot])).toBe(await realpath(dataFile));
    expect(() => resolveAssetFile(project, join(outside, "ext.txt"), [dataRoot])).toThrow(/之外/);
    expect(() => resolveAssetFile(project, dataRoot, [dataRoot])).toThrow(/普通文件/);

    await symlink(join(outside, "missing.tif"), join(project, "dangling.tif"));
    expect(() => canonicalTarget(join(project, "dangling.tif"))).toThrow(/失效的符号链接/);

    // openAssetFd 打开合法文件并返回 fd
    const { closeSync } = await import("node:fs");
    const fd = openAssetFd(project, dataFile, [dataRoot]);
    closeSync(fd);

    // childStepDir 校验
    vi.stubEnv("RSPI_STEP_DIR", "");
    expect(() => childStepDir(project)).toThrow(/缺少/);
    vi.stubEnv("RSPI_STEP_DIR", "../outside");
    expect(() => childStepDir(project)).toThrow(/之外|无效/);
    vi.stubEnv("RSPI_STEP_DIR", "outputs/t1/steps/s1");
    expect(childStepDir(project)).toBe(join(await realpath(project), "outputs/t1/steps/s1"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

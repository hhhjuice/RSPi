import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getAgentDir, getProjectPaths, getTaskDir } from "./paths.js";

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

import { constants } from "node:fs";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function keepExisting(create: Promise<void>): Promise<void> {
  try {
    await create;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** 只补齐缺失的文件；重复 init 保留模型、MCP 配置和用户记忆。 */
export async function runInit(agentDir: string, templates = import.meta.dirname): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  for (const dir of ["agents", "skills", "prompts", "memory"]) {
    await mkdir(join(agentDir, dir), { recursive: true });
  }
  const files = ["settings.json", "models.json", "mcp.json", "rspi.json", "APPEND_SYSTEM.md"];
  for (const agent of await readdir(join(templates, "agents"))) {
    if (agent.endsWith(".md")) files.push(join("agents", agent));
  }
  for (const file of files) {
    await keepExisting(copyFile(join(templates, file), join(agentDir, file), constants.COPYFILE_EXCL));
  }
  for (const file of ["AGENTS.md", "memory/user.md", "memory/lessons.md"]) {
    await keepExisting(writeFile(join(agentDir, file), "", { flag: "wx" }));
  }
}

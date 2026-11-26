import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
    const source = join(templates, file),
      destination = join(agentDir, file);
    await keepExisting(copyFile(source, destination, constants.COPYFILE_EXCL));
    // Stage 1 shipped zero-byte role and prompt templates. Keep every customized file.
    if (file === "APPEND_SYSTEM.md" || dirname(file) === "agents") {
      const existing = await lstat(destination);
      if (!existing.isFile() || existing.size !== 0) continue;
      const handle = await open(destination, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (stat.isFile() && stat.size === 0) await handle.writeFile(await readFile(source));
      } finally {
        await handle.close();
      }
    }
  }
  for (const file of ["AGENTS.md", "memory/user.md", "memory/lessons.md"]) {
    await keepExisting(writeFile(join(agentDir, file), "", { flag: "wx" }));
  }
}

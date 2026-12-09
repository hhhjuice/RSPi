import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const LEGACY_APPEND_SYSTEM_PROMPT = `You are a remote sensing analyst working inside RSPi. Inspect source imagery before proposing a plan. Use English remote sensing terms for tool_search. Refer to project assets by their registered IDs and use staged handles from the ledger for remote calls.

State the coordinate frame, CRS, bands and measurement units. Use quantitative sources for measurements and display_only views for visual checks. Verify results against the original imagery and overlays where available.

Separate observed, inferred, insufficient_evidence, not_observed and execution_failed findings. Cite evidence asset IDs, methods and limitations. Reply in the configured language.`;

function normalizePromptText(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

const NORMALIZED_LEGACY_APPEND_PROMPT = normalizePromptText(LEGACY_APPEND_SYSTEM_PROMPT);

async function keepExisting(create: Promise<void>): Promise<void> {
  try {
    await create;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * 清理旧版 `rspi init` 遗留的 `~/.rspi/APPEND_SYSTEM.md`：
 * - 文件为空或规范化空白/换行后与旧内置模板一致时删除；
 * - 用户已修改的内容原样保留；
 * - 符号链接或非普通文件不操作。
 */
export async function migrateLegacyPrompt(agentDir: string): Promise<boolean> {
  const target = join(agentDir, "APPEND_SYSTEM.md");
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  if (!info.isFile()) return false;

  let content: string;
  let before: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
  let handle;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    handle = await open(target, flags);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return false;
    before = {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
    content = await handle.readFile("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return false;
    throw error;
  } finally {
    await handle?.close();
  }

  const normalized = normalizePromptText(content);
  if (normalized !== "" && normalized !== NORMALIZED_LEGACY_APPEND_PROMPT) {
    return false;
  }

  try {
    const check = await lstat(target, { bigint: true });
    if (
      !check.isFile() ||
      check.dev !== before.dev ||
      check.ino !== before.ino ||
      check.size !== before.size ||
      check.mtimeNs !== before.mtimeNs ||
      check.ctimeNs !== before.ctimeNs
    ) {
      return false;
    }
    await unlink(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** 只补齐缺失的文件；重复 init 保留模型、MCP 配置和用户记忆。 */
export async function runInit(agentDir: string, templates = import.meta.dirname): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  for (const dir of ["agents", "skills", "prompts", "memory"]) {
    await mkdir(join(agentDir, dir), { recursive: true });
  }
  const files = ["settings.json", "models.json", "mcp.json", "rspi.json"];
  for (const agent of await readdir(join(templates, "agents"))) {
    if (agent.endsWith(".md")) files.push(join("agents", agent));
  }
  for (const file of files) {
    const source = join(templates, file),
      destination = join(agentDir, file);
    await keepExisting(copyFile(source, destination, constants.COPYFILE_EXCL));
    // Stage 1 shipped zero-byte role templates. Keep every customized file.
    if (dirname(file) === "agents") {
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

import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const LEGACY_APPEND_SYSTEM_PROMPT = "You are a remote sensing analyst working inside RSPi. Inspect source imagery before proposing a plan. Use English remote sensing terms for tool_search. Refer to project assets by their registered IDs and use staged handles from the ledger for remote calls.\n\nState the coordinate frame, CRS, bands and measurement units. Use quantitative sources for measurements and display_only views for visual checks. Verify results against the original imagery and overlays where available.\n\nSeparate observed, inferred, insufficient_evidence, not_observed and execution_failed findings. Cite evidence asset IDs, methods and limitations. Reply in the configured language.";
const norm = (t: string) => t.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).join("\n").trim();
const LEGACY_NORM = norm(LEGACY_APPEND_SYSTEM_PROMPT);
const keep = async (p: Promise<void>) => { try { await p; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } };

export async function migrateLegacyPrompt(agentDir: string): Promise<boolean> {
  const target = join(agentDir, "APPEND_SYSTEM.md"); let h;
  try {
    if (!(await lstat(target)).isFile()) return false;
    h = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const before = await h.stat({ bigint: true }); if (!before.isFile()) return false;
    const text = norm(await h.readFile("utf8")); await h.close(); h = undefined;
    if (text && text !== LEGACY_NORM) return false;
    const c = await lstat(target, { bigint: true });
    if (!c.isFile() || c.dev !== before.dev || c.ino !== before.ino || c.size !== before.size || c.mtimeNs !== before.mtimeNs || c.ctimeNs !== before.ctimeNs) return false;
    await unlink(target); return true;
  } catch (e) { if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) return false; throw e; }
  finally { await h?.close(); }
}

export async function runInit(agentDir: string, templates = import.meta.dirname): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  for (const dir of ["agents", "skills", "prompts", "memory"]) await mkdir(join(agentDir, dir), { recursive: true });
  const agents = (await readdir(join(templates, "agents"))).filter((f) => f.endsWith(".md")).map((f) => join("agents", f));
  for (const file of ["settings.json", "models.json", "mcp.json", "rspi.json", ...agents]) {
    const src = join(templates, file), dst = join(agentDir, file);
    await keep(copyFile(src, dst, constants.COPYFILE_EXCL));
    if (dirname(file) === "agents") {
      const st = await lstat(dst); if (!st.isFile() || st.size !== 0) continue;
      const h = await open(dst, constants.O_WRONLY | constants.O_NOFOLLOW);
      try { const s = await h.stat(); if (s.isFile() && s.size === 0) await h.writeFile(await readFile(src)); } finally { await h.close(); }
    }
  }
  for (const file of ["AGENTS.md", "memory/user.md", "memory/lessons.md"]) await keep(writeFile(join(agentDir, file), "", { flag: "wx" }));
}

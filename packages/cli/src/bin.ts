#!/usr/bin/env node
import { getAgentDir } from "@rspi/core/paths";
import { migrateLegacyPrompt, runInit } from "./init.js";

const args = process.argv.slice(2), agentDir = getAgentDir();
process.env.PI_CODING_AGENT_DIR = agentDir;
if (process.env.RSPI_SUBAGENT !== "1") {
  try { await migrateLegacyPrompt(agentDir); }
  catch (e) { console.error(`警告：迁移遗留 APPEND_SYSTEM.md 失败：${e instanceof Error ? e.message : String(e)}`); }
}

if (args[0] === "init") {
  await runInit(agentDir);
  console.log(`RSPi 配置目录已就绪 ${agentDir}`);
} else if (args[0] === "doctor") {
  process.exitCode = await (await import("./doctor.js")).runDoctor(process.argv[1], process.cwd(), agentDir);
} else if (args[0] === "web") {
  try { await (await import("./web.js")).runWeb(args.slice(1), process.argv[1], agentDir); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
} else if (args[0] === "__subagent-worker") {
  const [{ runSubagentWorker }, { buildExtensions }] = await Promise.all([import("@rspi/extension-subagent"), import("./extensions.js")]);
  await runSubagentWorker(buildExtensions());
} else {
  const [{ main }, { buildExtensions }] = await Promise.all([import("@earendil-works/pi-coding-agent"), import("./extensions.js")]);
  await main(args, { extensionFactories: buildExtensions() });
}

#!/usr/bin/env node
import { getAgentDir } from "@rspi/core/paths";
import { migrateLegacyPrompt, runInit } from "./init.js";

const args = process.argv.slice(2);
const agentDir = getAgentDir();
process.env.PI_CODING_AGENT_DIR = agentDir;

try {
  await migrateLegacyPrompt(agentDir);
} catch (error) {
  console.error(
    `警告：迁移遗留 APPEND_SYSTEM.md 失败：${error instanceof Error ? error.message : String(error)}`,
  );
}

if (args[0] === "init") {
  await runInit(agentDir);
  console.log(`RSPi 配置目录已就绪 ${agentDir}`);
} else if (args[0] === "doctor") {
  const { runDoctor } = await import("./doctor.js");
  process.exitCode = await runDoctor(process.argv[1], process.cwd(), agentDir);
} else if (args[0] === "web") {
  const { runWeb } = await import("./web.js");
  try {
    await runWeb(args.slice(1), process.argv[1], agentDir);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  const { main } = await import("@earendil-works/pi-coding-agent");
  const { buildExtensions } = await import("./extensions.js");
  await main(args, { extensionFactories: buildExtensions() });
}

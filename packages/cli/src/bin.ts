#!/usr/bin/env node
import { getAgentDir } from "@rspi/core/paths";

const args = process.argv.slice(2);
const agentDir = getAgentDir();
process.env.PI_CODING_AGENT_DIR = agentDir;

if (args[0] === "init") {
  const { runInit } = await import("./init.js");
  await runInit(agentDir);
  console.log(`RSPi 配置目录已就绪 ${agentDir}`);
} else if (args[0] === "doctor") {
  const { runDoctor } = await import("./doctor.js");
  process.exitCode = await runDoctor(process.argv[1], process.cwd(), agentDir);
} else {
  const { main } = await import("@earendil-works/pi-coding-agent");
  await main(args);
}

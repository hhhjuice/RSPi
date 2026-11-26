import permission from "@rspi/extension-permission";
import assets from "@rspi/extension-assets";
import geo from "@rspi/geo/extension";
import plan from "@rspi/extension-plan";
import subagent from "@rspi/extension-subagent";
import memory from "@rspi/extension-memory";
import report from "@rspi/extension-report";
import context from "@rspi/extension-context";
import prompt from "@rspi/extension-prompt";

export function buildExtensions() {
  return [
    { name: "permission", factory: permission },
    { name: "assets", factory: assets },
    { name: "geo", factory: geo },
    { name: "plan", factory: plan },
    { name: "subagent", factory: subagent },
    { name: "memory", factory: memory },
    { name: "report", factory: report },
    { name: "context", factory: context },
    { name: "prompt", factory: prompt },
  ];
}

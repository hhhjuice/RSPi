import type { LoadedMcpConfig } from "@earendil-works/pi-coding-agent";

const pi = import.meta.resolve("@earendil-works/pi-coding-agent");

// Pi 1.6.1 exports the type, while its native MCP config loader is private.
export async function loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }) {
  const moduleUrl = new URL("./extensions/mcp/config.js", pi).href;
  const { loadMcpConfig } = await import(moduleUrl) as {
    loadMcpConfig: (options: { agentDir: string; cwd: string; projectTrusted: boolean }) => LoadedMcpConfig;
  };
  return loadMcpConfig(options);
}

// Pi 1.6.1's native "mcp list" reads trust through ProjectTrustStore.get.
// The preload applies only to the validated cwd in this CLI process.
const trustPreload = "data:text/javascript," + encodeURIComponent(`
  const cwd = process.env.RSPI_MCP_PROBE_CWD;
  const trusted = process.env.RSPI_MCP_PROBE_TRUST;
  const trustModule = process.env.RSPI_MCP_PROBE_TRUST_MODULE;
  delete process.env.RSPI_MCP_PROBE_CWD;
  delete process.env.RSPI_MCP_PROBE_TRUST;
  delete process.env.RSPI_MCP_PROBE_TRUST_MODULE;
  if (cwd !== process.cwd() || (trusted !== "true" && trusted !== "false")) {
    throw new Error("Invalid MCP probe context");
  }
  const { ProjectTrustStore } = await import(trustModule);
  const get = ProjectTrustStore.prototype.get;
  ProjectTrustStore.prototype.get = function (path) {
    return path === cwd ? trusted === "true" : get.call(this, path);
  };
`);

export function mcpProbeTrust(cwd: string, trusted: boolean) {
  return {
    args: ["--import", trustPreload],
    env: {
      RSPI_MCP_PROBE_CWD: cwd,
      RSPI_MCP_PROBE_TRUST: String(trusted),
      RSPI_MCP_PROBE_TRUST_MODULE: new URL("./core/trust-manager.js", pi).href,
    },
  };
}

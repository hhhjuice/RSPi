import type { LoadedMcpConfig, McpServerConfig } from "@earendil-works/pi-coding-agent";

const pi = import.meta.resolve("@earendil-works/pi-coding-agent");

// Pi 1.6.1 exports the type, while its native MCP config loader and validator are private.
export async function loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }) {
  const moduleUrl = new URL("./extensions/mcp/config.js", pi).href;
  const { loadMcpConfig } = await import(moduleUrl) as {
    loadMcpConfig: (options: { agentDir: string; cwd: string; projectTrusted: boolean }) => LoadedMcpConfig;
  };
  return loadMcpConfig(options);
}

export async function validateMcpServerConfig(name: string, raw: unknown): Promise<McpServerConfig | string> {
  const moduleUrl = new URL("./core/mcp-servers.js", pi).href;
  const { validateMcpServerConfig } = await import(moduleUrl) as {
    validateMcpServerConfig: (name: string, raw: unknown) => McpServerConfig | string;
  };
  return validateMcpServerConfig(name, raw);
}

export interface StoredCredential {
  type: string;
  key?: string;
}

export interface PiAuthStorage {
  list(): Promise<readonly { providerId: string; type: string }[]>;
  read(provider: string): Promise<StoredCredential | undefined>;
  modify(
    provider: string,
    fn: (current: StoredCredential | undefined) => Promise<StoredCredential | undefined>,
  ): Promise<StoredCredential | undefined>;
  delete(provider: string): Promise<void>;
}

export async function openAuthStorage(authPath: string): Promise<{
  storage: PiAuthStorage;
  readRaw: (providerId: string) => StoredCredential | undefined;
}> {
  const moduleUrl = new URL("./core/auth-storage.js", pi).href;
  const { AuthStorage, readStoredCredential } = await import(moduleUrl) as {
    AuthStorage: { create(path: string): PiAuthStorage };
    readStoredCredential: (providerId: string, path: string) => StoredCredential | undefined;
  };
  return {
    storage: AuthStorage.create(authPath),
    readRaw: (providerId: string) => readStoredCredential(providerId, authPath),
  };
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

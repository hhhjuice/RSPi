import type { LoadedMcpConfig, McpServerConfig } from "@earendil-works/pi-coding-agent";

const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
const mod = <T>(rel: string) => {
  let cached: Promise<T> | undefined;
  return () => {
    if (!cached) {
      const pending = (import(new URL(rel, pi).href) as Promise<T>).catch((err) => {
        if (cached === pending) cached = undefined;
        throw err;
      });
      cached = pending;
    }
    return cached;
  };
};

const mcpConfigMod = mod<{ loadMcpConfig: (o: { agentDir: string; cwd: string; projectTrusted: boolean }) => LoadedMcpConfig }>("./extensions/mcp/config.js");
const mcpValidMod = mod<{ validateMcpServerConfig: (name: string, raw: unknown) => McpServerConfig | string }>("./core/mcp-servers.js");
const authMod = mod<{
  AuthStorage: { create(path: string): PiAuthStorage };
  readStoredCredential: (providerId: string, path: string) => StoredCredential | undefined;
}>("./core/auth-storage.js");

export interface StoredCredential { type: string; key?: string }
export interface PiAuthStorage {
  list(): Promise<readonly { providerId: string; type: string }[]>;
  read(provider: string): Promise<StoredCredential | undefined>;
  modify(provider: string, fn: (c: StoredCredential | undefined) => Promise<StoredCredential | undefined>): Promise<StoredCredential | undefined>;
  delete(provider: string): Promise<void>;
}

export async function loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }) {
  return (await mcpConfigMod()).loadMcpConfig(options);
}
export async function validateMcpServerConfig(name: string, raw: unknown) {
  return (await mcpValidMod()).validateMcpServerConfig(name, raw);
}
export async function openAuthStorage(authPath: string) {
  const { AuthStorage, readStoredCredential } = await authMod();
  return {
    storage: AuthStorage.create(authPath),
    readRaw: (providerId: string) => readStoredCredential(providerId, authPath),
  };
}

const trustPreload = "data:text/javascript," + encodeURIComponent(
  `const c=process.env.RSPI_MCP_PROBE_CWD,t=process.env.RSPI_MCP_PROBE_TRUST,m=process.env.RSPI_MCP_PROBE_TRUST_MODULE;` +
  `delete process.env.RSPI_MCP_PROBE_CWD;delete process.env.RSPI_MCP_PROBE_TRUST;delete process.env.RSPI_MCP_PROBE_TRUST_MODULE;` +
  `if(c!==process.cwd()||(t!=="true"&&t!=="false"))throw new Error("Invalid MCP probe context");` +
  `const{ProjectTrustStore}=await import(m);const g=ProjectTrustStore.prototype.get;` +
  `ProjectTrustStore.prototype.get=function(p){return p===c?t==="true":g.call(this,p);};`,
);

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

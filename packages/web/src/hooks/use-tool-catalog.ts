import { useCallback, useEffect, useMemo, useState } from "react";
import { restApi, type ToolCatalogEntry } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";

const mcpNamespace = (name: string) => name.replace(/-/g, "_");

export function useToolCatalog(projectId?: string, enabled = true) {
  const mcpVersion = useWorkspaceVersion("settings/mcp");
  const trustVersion = useWorkspaceVersion("settings/project-trust");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [baseItems, setBaseItems] = useState<ToolCatalogEntry[]>([]);
  const [mcpItems, setMcpItems] = useState<ToolCatalogEntry[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setMcpLoading(true);

    void restApi
      .getToolCatalog(projectId)
      .then((res) => {
        if (active) setBaseItems(res.tools ?? []);
      })
      .catch(() => {
        if (active) setBaseItems([]);
      });

    void restApi
      .getMcpSettings(projectId)
      .then((status) => {
        if (!active) return;
        const dynamicTools: ToolCatalogEntry[] = [];
        for (const server of status.servers ?? []) {
          if (!server.enabled || server.tools.length === 0) continue;
          const ns = mcpNamespace(server.name);
          for (const toolName of server.tools) {
            dynamicTools.push({
              id: `mcp__${ns}__${toolName}`,
              label: `${server.name} · ${toolName}`,
              group: "mcp",
              server: server.name,
            });
          }
        }
        setMcpItems(dynamicTools);
      })
      .catch(() => {
        if (active) setMcpItems([]);
      })
      .finally(() => {
        if (active) setMcpLoading(false);
      });

    return () => {
      active = false;
    };
  }, [projectId, enabled, mcpVersion, trustVersion, reloadNonce]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const merged: ToolCatalogEntry[] = [];
    for (const entry of [...baseItems, ...mcpItems]) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
    return merged;
  }, [baseItems, mcpItems]);

  return { items, mcpLoading, reload };
}

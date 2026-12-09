import { useCallback, useEffect, useMemo, useState } from "react";
import { restApi, type ToolCatalogEntry } from "@/protocol/rest";
import { useWorkspaceVersion } from "@/stores/workspace-store";

export function useToolCatalog(projectId?: string, enabled = true) {
  const mcpVersion = useWorkspaceVersion("settings/mcp");
  const trustVersion = useWorkspaceVersion("settings/project-trust");
  const [nonce, setNonce] = useState(0);
  const [baseItems, setBaseItems] = useState<ToolCatalogEntry[]>([]);
  const [mcpItems, setMcpItems] = useState<ToolCatalogEntry[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setMcpLoading(true);
    void restApi.getToolCatalog(projectId)
      .then((res) => active && setBaseItems(res.tools ?? []))
      .catch(() => active && setBaseItems([]));
    void restApi.getMcpSettings(projectId)
      .then((status) => {
        if (!active) return;
        setMcpItems((status.servers ?? []).flatMap((s) => !s.enabled ? [] : s.tools.map((t) => ({
          id: `mcp__${s.name.replace(/-/g, "_")}__${t}`, label: `${s.name} · ${t}`, group: "mcp" as const, server: s.name,
        }))));
      })
      .catch(() => active && setMcpItems([]))
      .finally(() => active && setMcpLoading(false));
    return () => { active = false; };
  }, [projectId, enabled, mcpVersion, trustVersion, nonce]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    return [...baseItems, ...mcpItems].filter((e) => !seen.has(e.id) && (seen.add(e.id), true));
  }, [baseItems, mcpItems]);

  return { items, mcpLoading, reload };
}

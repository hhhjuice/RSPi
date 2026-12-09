import { create } from "zustand";

interface WorkspaceState {
  versions: Record<string, number>;
  reconnectVersion: number;
  invalidate: (paths: string[], includeDirectories?: boolean) => void;
  mapRequest: number;
  showMap: () => void;
  fileReference: { path: string } | null;
  insertFile: (path: string) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  versions: Object.create(null),
  reconnectVersion: 0,
  invalidate(paths, includeDirectories = true) {
    const keys = new Set<string>();
    for (const p of paths) {
      if (!includeDirectories) { keys.add(p); continue; }
      keys.add(".");
      const parts = p.split("/").filter((seg) => seg && seg !== ".");
      for (let i = 1; i <= parts.length; i++) keys.add(parts.slice(0, i).join("/"));
    }
    set((s) => {
      const versions: Record<string, number> = Object.assign(Object.create(null), s.versions);
      for (const k of keys) versions[k] = (versions[k] ?? 0) + 1;
      return { versions };
    });
  },
  mapRequest: 0,
  showMap: () => set((s) => ({ mapRequest: s.mapRequest + 1 })),
  fileReference: null,
  insertFile: (path) => set({ fileReference: { path } }),
}));

export const useWorkspaceVersion = (key: string) => useWorkspaceStore((s) => s.reconnectVersion + (s.versions[key] ?? 0));

import { create } from "zustand";

/** Version only the changed file and its ancestors so mounted readers can refetch. */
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
    for (const path of paths) {
      if (!includeDirectories) {
        keys.add(path);
        continue;
      }
      keys.add(".");
      const parts = path.split("/").filter((part) => part && part !== ".");
      for (let i = 1; i <= parts.length; i++) keys.add(parts.slice(0, i).join("/"));
    }
    set((state) => {
      const versions: Record<string, number> = Object.assign(Object.create(null), state.versions);
      for (const key of keys) versions[key] = (versions[key] ?? 0) + 1;
      return { versions };
    });
  },
  mapRequest: 0,
  showMap: () => set((state) => ({ mapRequest: state.mapRequest + 1 })),
  fileReference: null,
  insertFile: (path) => set({ fileReference: { path } }),
}));

export function useWorkspaceVersion(key: string): number {
  return useWorkspaceStore((s) => s.reconnectVersion + (s.versions[key] ?? 0));
}

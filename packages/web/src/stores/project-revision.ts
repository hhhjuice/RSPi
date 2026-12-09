export interface ProjectRevision { order: number; historyTime?: number; }

let order = 0;
const revisions = new WeakMap<object, ProjectRevision>();

export const currentRevision = (): ProjectRevision => ({ order: ++order });
export const historyRevision = (ts: string): ProjectRevision => ({ order: 0, historyTime: Date.parse(ts) || 0 });

export function reconcileRecord<T extends object>(current: T | undefined, next: T, incoming: ProjectRevision): T {
  if (current) {
    const prev = revisions.get(current);
    if ((!prev && incoming.order === 0) || (prev && prev.order > incoming.order)) return current;
    if (prev?.order === incoming.order && (prev.historyTime ?? 0) > (incoming.historyTime ?? 0)) return current;
  }
  const accepted = { ...next };
  revisions.set(accepted, incoming);
  return accepted;
}

export function reconcileRows<T extends object>(
  current: readonly T[], incoming: readonly T[], key: (row: T) => string, rev: ProjectRevision,
): T[] {
  const prev = new Map(current.map((r) => [key(r), r]));
  const rows = incoming.map((r) => { const id = key(r); const acc = reconcileRecord(prev.get(id), r, rev); prev.delete(id); return acc; });
  return [...rows, ...prev.values()];
}

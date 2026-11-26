/** Project REST reads and live events share a local order. History can only fill
 * missing rows or advance another history fallback for the same record. */
export interface ProjectRevision {
  order: number;
  historyTime?: number;
}

let order = 0;
const revisions = new WeakMap<object, ProjectRevision>();

export function currentRevision(): ProjectRevision {
  return { order: ++order };
}
export function historyRevision(timestamp: string): ProjectRevision {
  return { order: 0, historyTime: Date.parse(timestamp) || 0 };
}

export function reconcileRecord<T extends object>(
  current: T | undefined,
  next: T,
  incoming: ProjectRevision,
): T {
  if (current) {
    const previous = revisions.get(current);
    // Unstamped rows can be supplied by existing callers. Treat them as an existing snapshot.
    if (!previous && incoming.order === 0) return current;
    if (previous && previous.order > incoming.order) return current;
    if (previous?.order === incoming.order && (previous.historyTime ?? 0) > (incoming.historyTime ?? 0))
      return current;
  }
  const accepted = { ...next };
  revisions.set(accepted, incoming);
  return accepted;
}

export function reconcileRows<T extends object>(
  current: readonly T[],
  incoming: readonly T[],
  key: (row: T) => string,
  revision: ProjectRevision,
): T[] {
  const previous = new Map(current.map((row) => [key(row), row]));
  const rows = incoming.map((row) => {
    const id = key(row);
    const accepted = reconcileRecord(previous.get(id), row, revision);
    previous.delete(id);
    return accepted;
  });
  return [...rows, ...previous.values()];
}

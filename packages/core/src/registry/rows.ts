import { realpathSync } from "node:fs";
import { resolve, relative, sep, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { GeoAsset, RemoteRef } from "@rspi/protocol";

interface AssetRow {
  asset_id: string;
  task_id: string | null;
  local_path: string | null;
  composite_hash: string | null;
  kind: GeoAsset["kind"];
  data_role: GeoAsset["dataRole"] | null;
  spatial_json: string | null;
  spectral_json: string | null;
  produced_by_json: string | null;
  notes: string | null;
}
interface RefRow {
  server: string;
  handle: string;
  status: RemoteRef["status"];
  staged_at: string | null;
  expires_at: string | null;
  download_url: string | null;
}

export function listAssets(
  db: DatabaseSync,
  root: string,
  filters: { assetId?: string; taskId?: string; kind?: string; q?: string },
) {
  const clauses: string[] = [],
    values: string[] = [];
  for (const [key, col] of [
    ["assetId", "asset_id"],
    ["taskId", "task_id"],
    ["kind", "kind"],
  ] as const) {
    if (filters[key] !== undefined) {
      clauses.push(col + " = ?");
      values.push(filters[key]);
    }
  }
  if (filters.q) {
    clauses.push(
      "instr(lower(asset_id || ' ' || coalesce(local_path,'') || ' ' || coalesce(notes,'')), lower(?)) > 0",
    );
    values.push(filters.q);
  }
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const rows = db
    .prepare("SELECT * FROM assets" + where + " ORDER BY rowid")
    .all(...values) as unknown as AssetRow[];
  const files = db.prepare("SELECT realpath FROM asset_files WHERE asset_id=? ORDER BY realpath");
  const refs = db.prepare(
    "SELECT * FROM remote_refs WHERE asset_id=? AND composite_hash=? AND handle IS NOT NULL ORDER BY server",
  );
  const canonical = realpathSync(root);
  const normalize = (path: string) => {
    const rel = relative(resolve(root), resolve(root, path));
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
      ? resolve(canonical, rel)
      : resolve(root, path);
  };
  return rows.map((row): GeoAsset => {
    const main = row.local_path ? normalize(row.local_path) : undefined;
    const companions = files
      .all(row.asset_id)
      .map((file) => String(file.realpath))
      .filter((path) => normalize(path) !== main)
      .map((path) => {
        const rel = relative(canonical, normalize(path));
        return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? path : rel;
      });
    const remoteRefs = (refs.all(row.asset_id, row.composite_hash) as unknown as RefRow[]).map((ref) => [
      ref.server,
      {
        server: ref.server,
        handle: ref.handle,
        status: ref.status,
        stagedAt: ref.staged_at ?? undefined,
        expiresAt: ref.expires_at ?? undefined,
        downloadUrl: ref.download_url ?? undefined,
      } satisfies RemoteRef,
    ]);
    return {
      assetId: row.asset_id,
      taskId: row.task_id ?? undefined,
      localPath: row.local_path ?? undefined,
      kind: row.kind,
      dataRole: row.data_role ?? undefined,
      notes: row.notes ?? undefined,
      spatial: row.spatial_json ? JSON.parse(row.spatial_json) : undefined,
      spectral: row.spectral_json ? JSON.parse(row.spectral_json) : undefined,
      producedBy: row.produced_by_json ? JSON.parse(row.produced_by_json) : undefined,
      compositeHash: row.composite_hash ?? undefined,
      companions: companions.length ? companions : undefined,
      remoteRefs: remoteRefs.length ? Object.fromEntries(remoteRefs) : undefined,
    };
  });
}

import type { GeoAsset } from "@rspi/protocol";

export type ComputeCapability = "warp" | "resample" | "translate" | "band_math" | "rasterize" | "polygonize";

export interface ComputeBackend {
  id: string;
  capabilities(): Promise<ComputeCapability[]>;
  run(
    op: { kind: ComputeCapability; inputs: GeoAsset[]; options: Record<string, unknown> },
    ctx: { cwd: string; signal?: AbortSignal },
  ): Promise<GeoAsset>;
}

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  trusted?: boolean;
  needsTrust?: boolean;
}

export interface SessionSummary {
  id: string;
  projectId: string;
  name?: string;
  updatedAt: string;
  archived?: boolean;
}

export interface SlashCommandItem {
  name: string;
  description?: string;
  source: "builtin" | "extension" | "prompt" | "skill";
}

export interface RemoteRef {
  server: string;
  handle: string;
  status: "staging" | "ready" | "failed";
  stagedAt?: string;
  expiresAt?: string;
  downloadUrl?: string;
}

export interface GeoAsset {
  assetId: string;
  taskId?: string;
  localPath?: string;
  companions?: string[];
  compositeHash?: string;
  remoteRefs?: Record<string, RemoteRef>;
  kind: "raster" | "vector" | "image" | "table" | "report" | "other";
  dataRole?: "quantitative" | "categorical" | "display_only" | "metadata";
  spatial?: {
    frame: "pixel" | "projected" | "geographic";
    crs: string | null;
    width?: number;
    height?: number;
    pixelSize?: [number, number];
    bbox?: [number, number, number, number];
    fileSize?: number;
    isCog?: boolean;
    blockBytes?: number;
    overviewLevels?: number[][];
    bboxWgs84?: [number, number, number, number];
    parentTransform?: { parentId: string; affine: number[] };
  };
  spectral?: {
    bandCount: number;
    dtype: string;
    /** Whether TIFF ExtraSamples declares an alpha channel. Absent from older inspections. */
    hasAlpha?: boolean;
    nodata?: number | null;
    validRatio?: number;
    displayRanges?: Array<[number, number] | null>;
    bandSemantics?: string[];
  };
  producedBy?: { tool: string; toolCallId: string; stepId?: string; args?: unknown };
  notes?: string;
}

export interface PlanStep {
  id: string;
  title: string;
  /** main 或子智能体角色名。 */
  executor: string;
  dependsOn: string[];
  server?: string;
  inputs?: string[];
  tools?: string[];
  status: "pending" | "running" | "done" | "failed" | "skipped";
  result?: { summary: string; assets: string[]; verified?: boolean };
  metrics?: {
    startedAt?: string;
    endedAt?: string;
    model?: string;
    tokens?: number;
    bytesUp?: number;
    bytesDown?: number;
  };
}

export interface Plan {
  implicit?: boolean;
  taskId: string;
  goal: string;
  status: "draft" | "approved" | "running" | "done" | "failed" | "cancelled";
  inputs: string[];
  steps: PlanStep[];
  revisions: Array<{ at: string; reason: string; diff: string }>;
}

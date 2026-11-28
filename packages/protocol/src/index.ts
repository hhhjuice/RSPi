import type {
  ContextUsage,
  CustomEntry,
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcSessionState,
  SessionEntry,
  SessionStats,
} from "@earendil-works/pi-coding-agent";
import type { GeoAsset, Plan, SessionSummary, SlashCommandItem } from "./domain.js";

export const MAX_WS_CLIENT_MESSAGE_BYTES = 16 * 1024 * 1024;

export type { GeoAsset, Plan, PlanStep, Project, RemoteRef, SessionSummary, SlashCommandItem } from "./domain.js";
export type {
  ContextUsage,
  JsonAgentSessionEvent,
  RpcExtensionUIResponse,
  SessionEntry,
  SessionStats,
};

export type ThinkingLevel = RpcSessionState["thinkingLevel"];
export type PermissionMode = "default" | "yolo";

export interface RspiEntryData {
  "rspi-plan": Plan;
  "rspi-asset": GeoAsset;
  "rspi-task": { taskId: string; goal?: string; status: Plan["status"] };
  "rspi-report": { taskId: string; path: string; summary: string; artifacts?: string[] };
  "rspi-files": { paths: string[] };
  "rspi-memory": { path: string; scope?: "project" | "global" };
  "rspi-settings": {
    section: "models" | "agents" | "permissions" | "mcp" | "skills" | "map" | "project-trust";
  };
  "rspi-permission": { mode: PermissionMode };
}

/** 已知 RSPi 条目，保留 Pi 的 id、parentId 和 timestamp 用于重放。 */
export type RspiEntry = {
  [K in keyof RspiEntryData]: CustomEntry<RspiEntryData[K]> & {
    customType: K;
    data: RspiEntryData[K];
  };
}[keyof RspiEntryData];

export interface SessionState {
  status: "running" | "idle" | "reclaimed";
  pendingUiCount?: number;
  model?: { provider: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
  availableThinkingLevels?: ThinkingLevel[];
  permissionMode?: PermissionMode;
  contextUsage?: ContextUsage;
  usage?: Pick<SessionStats, "tokens" | "cost">;
}

export type SessionListItem = SessionSummary & { state: SessionState };

// 清除状态栏或组件时，RPC 的 JSON 序列化会省略 undefined 字段。
export type WireUiRequest = Exclude<RpcExtensionUIRequest, { method: "setStatus" | "setWidget" }>
  | (Omit<Extract<RpcExtensionUIRequest, { method: "setStatus" }>, "statusText"> & { statusText?: string })
  | (Omit<Extract<RpcExtensionUIRequest, { method: "setWidget" }>, "widgetLines"> & { widgetLines?: string[] });

export type InteractiveUiRequest = Extract<WireUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

export type WorkspaceChange = {
  [K in "rspi-files" | "rspi-memory" | "rspi-settings"]: { customType: K; data: RspiEntryData[K] };
}["rspi-files" | "rspi-memory" | "rspi-settings"];

export type WsServerMessage =
  | { type: "project_change"; change: WorkspaceChange }
  | { type: "event"; seq: number; payload: JsonAgentSessionEvent; replayed?: boolean }
  /** 缓冲未命中时按条目 id 合并历史，再从 seq 接收实时事件。 */
  | { type: "history"; seq: number; entries: SessionEntry[]; leafId: string | null }
  | { type: "ui_request"; request: WireUiRequest }
  | { type: "ui_resolved"; id: string }
  | { type: "command_error"; command?: WsClientMessage["type"]; message: string }
  | { type: "session_state"; state: SessionState };

type RpcPrompt = Extract<RpcCommand, { type: "prompt" }>;

export type WsClientMessage =
  | {
      type: "prompt";
      text: string;
      images?: RpcPrompt["images"];
      attachments?: string[];
      files?: string[];
      mode?: RpcPrompt["streamingBehavior"];
    }
  | Extract<RpcCommand, { type: "abort" | "set_thinking_level" | "compact" }>
  | (Extract<RpcCommand, { type: "set_model" }> & { thinkingLevel?: ThinkingLevel })
  | { type: "set_permission_mode"; mode: PermissionMode }
  | { type: "ui_response"; response: RpcExtensionUIResponse };

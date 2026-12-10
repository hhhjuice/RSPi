import type { PermissionMode, SessionEntry, SessionState, WsServerMessage } from "@rspi/protocol";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { currentRevision, historyRevision } from "@/stores/project-revision";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

export interface SessionRouterCallbacks {
  onCursor?: (cursor: { lastSeq?: number; lastEntryId?: string }) => void;
  onHistory?: (frame: Extract<WsServerMessage, { type: "history" }>) => void;
  onSessionState?: (sessionId: string, state: SessionState) => void;
  onSessionRenamed?: (sessionId: string, name: string | undefined) => void;
  onPermissionMode?: (sessionId: string, mode: PermissionMode) => void;
  onCommandError?: (message: string) => void;
  onRefreshSessions?: () => void;
  onProjectTrustChange?: () => void;
  onCustomMessageEnd?: () => void;
  onLedgerReplay?: (taskId?: string) => void;
  batched?: boolean;
}

export function extractPermissionMode(entries: readonly SessionEntry[]): PermissionMode | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === "rspi-permission") {
      const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
      if (mode === "yolo" || mode === "default") return mode;
    }
  }
  return undefined;
}

function invalidateWorkspace(customType: string, value: unknown): void {
  if (!value || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  const { invalidate } = useWorkspaceStore.getState();
  if (customType === "rspi-files" && Array.isArray(data.paths)) {
    invalidate(data.paths.filter((p): p is string => typeof p === "string"));
  } else if (customType === "rspi-memory" && typeof data.path === "string" && data.scope !== "global") {
    invalidate([`.pi/rspi/memory/${data.path.split("/").at(-1)}`]);
  } else if (customType === "rspi-settings" && typeof data.section === "string") {
    invalidate([`settings/${data.section}`], false);
  }
}

export function replayCustomEntries(
  entries: readonly SessionEntry[],
  source: "history" | "live" = "history",
  onLedgerReplay?: (taskId?: string) => void,
): void {
  const planStore = usePlanStore.getState();
  const changedFiles = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    const data = entry.data && typeof entry.data === "object" ? (entry.data as Record<string, unknown>) : null;
    if (entry.customType === "rspi-plan" || entry.customType === "rspi-task" || entry.customType === "rspi-report") {
      planStore.applyEntry(entry, source === "live" ? currentRevision() : historyRevision(entry.timestamp));
      if (source === "history" && typeof data?.taskId === "string") onLedgerReplay?.(data.taskId);
    }
    if (!data) continue;
    if (entry.customType === "rspi-asset" && typeof data.localPath === "string") changedFiles.add(data.localPath);
    else if (entry.customType === "rspi-report" && typeof data.path === "string") changedFiles.add(data.path);
    else if (entry.customType === "rspi-plan" && typeof data.taskId === "string") changedFiles.add(`outputs/${data.taskId}/plan.json`);
    else invalidateWorkspace(entry.customType, data);
  }
  if (changedFiles.size) useWorkspaceStore.getState().invalidate([...changedFiles]);
}

export function dispatchServerMessage(
  sessionId: string,
  frame: WsServerMessage,
  cb: SessionRouterCallbacks = {},
): void {
  switch (frame.type) {
    case "project_change":
      if (frame.change.customType === "rspi-settings" && frame.change.data.section === "project-trust") cb.onProjectTrustChange?.();
      else invalidateWorkspace(frame.change.customType, frame.change.data);
      return;
    case "history": {
      const lastEntryId = frame.entries.at(-1)?.id;
      cb.onCursor?.({ lastSeq: frame.seq, ...(lastEntryId ? { lastEntryId } : {}) });
      if (cb.onHistory) cb.onHistory(frame);
      else useChatStore.getState().clearStreamingDraft();
      if (frame.entries.length > 0) {
        useChatStore.getState().mergeHistory(frame.entries, frame.leafId);
        replayCustomEntries(frame.entries, "history", cb.onLedgerReplay);
        const mode = extractPermissionMode(frame.entries);
        if (mode) cb.onPermissionMode?.(sessionId, mode);
      }
      return;
    }
    case "event": {
      const { payload } = frame;
      const lastEntryId = payload.type === "entry_appended" ? payload.entry.id : undefined;
      cb.onCursor?.({ lastSeq: frame.seq, ...(lastEntryId ? { lastEntryId } : {}) });
      const chat = useChatStore.getState();
      if (cb.batched) chat.enqueueEvent(payload);
      else chat.applyEvent(payload);
      if (payload.type === "entry_appended") {
        replayCustomEntries([payload.entry], frame.replayed ? "history" : "live", cb.onLedgerReplay);
        const mode = extractPermissionMode([payload.entry]);
        if (mode) cb.onPermissionMode?.(sessionId, mode);
      } else if (payload.type === "tool_execution_end" && !payload.isError && (payload.toolName === "write" || payload.toolName === "edit")) {
        const path = useChatStore.getState().toolCalls[payload.toolCallId]?.args.path;
        if (typeof path === "string") useWorkspaceStore.getState().invalidate([path]);
      } else if (payload.type === "session_info_changed") cb.onSessionRenamed?.(sessionId, payload.name);
      else if (payload.type === "agent_settled") cb.onRefreshSessions?.();
      else if (payload.type === "message_end" && payload.message?.role === "custom" && payload.message.display) cb.onCustomMessageEnd?.();
      return;
    }
    case "session_state":
      if (frame.state.status === "reclaimed" || frame.state.pendingUiCount === 0) useUiRequestStore.getState().clearPendingDialogs();
      cb.onSessionState?.(sessionId, frame.state);
      if (frame.state.status === "reclaimed" || (frame.state.status === "idle" && !(frame.state.pendingUiCount && frame.state.pendingUiCount > 0))) {
        useChatStore.getState().settleToolCalls();
      }
      return;
    case "ui_request":
      useUiRequestStore.getState().receiveRequest(frame.request);
      return;
    case "ui_resolved":
      useUiRequestStore.getState().resolveRequest(frame.id);
      cb.onRefreshSessions?.();
      return;
    case "command_error":
      if (!frame.command || frame.command === "ui_response") useUiRequestStore.getState().clearSubmitting();
      cb.onCommandError?.(frame.message);
      useUiRequestStore.getState().pushNotification(frame.message, "error");
      return;
  }
}

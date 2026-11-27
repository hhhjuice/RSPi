import type { PermissionMode, SessionEntry, SessionState, WsServerMessage } from "@rspi/protocol";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { currentRevision, historyRevision } from "@/stores/project-revision";
import { useUiRequestStore } from "@/stores/ui-request-store";
import { useWorkspaceStore } from "@/stores/workspace-store";

export interface SessionRouterCallbacks {
  onCursor?: (cursor: { lastSeq?: number; lastEntryId?: string }) => void;
  onSessionState?: (sessionId: string, state: SessionState) => void;
  onSessionRenamed?: (sessionId: string, name: string | undefined) => void;
  onPermissionMode?: (sessionId: string, mode: PermissionMode) => void;
  onCommandError?: (message: string) => void;
  onRefreshSessions?: () => void;
  onProjectTrustChange?: () => void;
  onCustomMessageEnd?: () => void;
  onLedgerReplay?: (taskId?: string) => void;
}

export function extractPermissionMode(entries: readonly SessionEntry[]): PermissionMode | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === "rspi-permission") {
      const data = entry.data as { mode?: unknown } | undefined;
      if (data?.mode === "yolo" || data?.mode === "default") return data.mode;
    }
  }
  return undefined;
}

function invalidateWorkspace(customType: string, value: unknown): void {
  if (!value || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  const { invalidate } = useWorkspaceStore.getState();
  if (customType === "rspi-files" && Array.isArray(data.paths)) {
    invalidate(data.paths.filter((path): path is string => typeof path === "string"));
  } else if (customType === "rspi-memory" && typeof data.path === "string" && data.scope !== "global") {
    const file = data.path.split("/").at(-1);
    invalidate([".pi/rspi/memory/" + file]);
  } else if (customType === "rspi-settings" && typeof data.section === "string") {
    invalidate(["settings/" + data.section], false);
  }
}

export function replayCustomEntries(entries: readonly SessionEntry[], source: "history" | "live" = "history",
  onLedgerReplay?: (taskId?: string) => void): void {
  const planStore = usePlanStore.getState();
  const assetStore = useAssetStore.getState();
  const changedFiles = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    const revision = source === "live" ? currentRevision() : historyRevision(entry.timestamp);
    if (
      entry.customType === "rspi-plan" ||
      entry.customType === "rspi-task" ||
      entry.customType === "rspi-report"
    ) {
      planStore.applyEntry(entry, revision);
      if (source === "history" && entry.data && typeof entry.data === "object" && "taskId" in entry.data && typeof entry.data.taskId === "string") {
        onLedgerReplay?.(entry.data.taskId);
      }
    } else if (entry.customType === "rspi-asset") {
      assetStore.applyEntry(entry, revision);
      if (source === "history") onLedgerReplay?.();
    }

    const data = entry.data;
    if (!data || typeof data !== "object") continue;
    if (entry.customType === "rspi-asset" && "localPath" in data && typeof data.localPath === "string") {
      changedFiles.add(data.localPath);
    } else if (entry.customType === "rspi-report" && "path" in data && typeof data.path === "string") {
      changedFiles.add(data.path);
    } else if (entry.customType === "rspi-plan" && "taskId" in data && typeof data.taskId === "string") {
      changedFiles.add(`outputs/${data.taskId}/plan.json`);
    } else {
      invalidateWorkspace(entry.customType, data);
    }
  }
  if (changedFiles.size) useWorkspaceStore.getState().invalidate([...changedFiles]);
}

export function dispatchServerMessage(
  sessionId: string,
  frame: WsServerMessage,
  callbacks: SessionRouterCallbacks = {},
): void {
  switch (frame.type) {
    case "project_change":
      if (frame.change.customType === "rspi-settings" && frame.change.data.section === "project-trust") {
        callbacks.onProjectTrustChange?.();
      } else {
        invalidateWorkspace(frame.change.customType, frame.change.data);
      }
      return;
    case "history": {
      const lastEntryId = frame.entries.at(-1)?.id;
      callbacks.onCursor?.({
        lastSeq: frame.seq,
        ...(lastEntryId ? { lastEntryId } : {}),
      });
      if (frame.entries.length > 0) {
        useChatStore.getState().mergeHistory(frame.entries, frame.leafId);
        replayCustomEntries(frame.entries, "history", callbacks.onLedgerReplay);
        const mode = extractPermissionMode(frame.entries);
        if (mode) callbacks.onPermissionMode?.(sessionId, mode);
      }
      return;
    }

    case "event": {
      const { payload } = frame;
      const lastEntryId = payload.type === "entry_appended" ? payload.entry.id : undefined;
      callbacks.onCursor?.({
        lastSeq: frame.seq,
        ...(lastEntryId ? { lastEntryId } : {}),
      });

      useChatStore.getState().applyEvent(payload);

      if (payload.type === "entry_appended") {
        replayCustomEntries([payload.entry], frame.replayed ? "history" : "live", callbacks.onLedgerReplay);
        const mode = extractPermissionMode([payload.entry]);
        if (mode) callbacks.onPermissionMode?.(sessionId, mode);
      } else if (payload.type === "tool_execution_end" && !payload.isError && ["write", "edit"].includes(payload.toolName)) {
        const path = useChatStore.getState().toolCalls[payload.toolCallId]?.args.path;
        if (typeof path === "string") useWorkspaceStore.getState().invalidate([path]);
      } else if (payload.type === "session_info_changed") {
        callbacks.onSessionRenamed?.(sessionId, payload.name);
      } else if (payload.type === "agent_settled") {
        callbacks.onRefreshSessions?.();
      } else if (payload.type === "message_end" && payload.message?.role === "custom" && payload.message.display) {
        callbacks.onCustomMessageEnd?.();
      }
      return;
    }

    case "session_state": {
      if (frame.state.status === "reclaimed" || frame.state.pendingUiCount === 0) {
        useUiRequestStore.getState().clearPendingDialogs();
      }
      callbacks.onSessionState?.(sessionId, frame.state);
      return;
    }

    case "ui_request": {
      useUiRequestStore.getState().receiveRequest(frame.request);
      return;
    }

    case "ui_resolved": {
      useUiRequestStore.getState().resolveRequest(frame.id);
      callbacks.onRefreshSessions?.();
      return;
    }

    case "command_error": {
      if (!frame.command || frame.command === "ui_response") {
        useUiRequestStore.getState().clearSubmitting();
      }
      callbacks.onCommandError?.(frame.message);
      useUiRequestStore.getState().pushNotification(frame.message, "error");
      return;
    }
  }
}

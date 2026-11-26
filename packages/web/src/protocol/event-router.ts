import type { SessionEntry, SessionState, WsServerMessage } from "@rspi/protocol";
import { useAssetStore } from "@/stores/asset-store";
import { useChatStore } from "@/stores/chat-store";
import { usePlanStore } from "@/stores/plan-store";
import { useUiRequestStore } from "@/stores/ui-request-store";

export interface SessionRouterCallbacks {
  onCursor?: (cursor: { lastSeq?: number; lastEntryId?: string }) => void;
  onSessionState?: (sessionId: string, state: SessionState) => void;
  onSessionRenamed?: (sessionId: string, name: string | undefined) => void;
  onCommandError?: (message: string) => void;
  onRefreshSessions?: () => void;
  onCustomMessageEnd?: () => void;
}

export function replayCustomEntries(entries: readonly SessionEntry[]): void {
  const planStore = usePlanStore.getState();
  const assetStore = useAssetStore.getState();
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (
      entry.customType === "rspi-plan" ||
      entry.customType === "rspi-task" ||
      entry.customType === "rspi-report"
    ) {
      planStore.applyEntry(entry);
    } else if (entry.customType === "rspi-asset") {
      assetStore.applyEntry(entry);
    }
  }
}

export function dispatchServerMessage(
  sessionId: string,
  frame: WsServerMessage,
  callbacks: SessionRouterCallbacks = {},
): void {
  switch (frame.type) {
    case "history": {
      const lastEntryId = frame.entries.at(-1)?.id;
      callbacks.onCursor?.({
        lastSeq: frame.seq,
        ...(lastEntryId ? { lastEntryId } : {}),
      });
      if (frame.entries.length > 0) {
        useChatStore.getState().mergeHistory(frame.entries, frame.leafId);
        replayCustomEntries(frame.entries);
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
        replayCustomEntries([payload.entry]);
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

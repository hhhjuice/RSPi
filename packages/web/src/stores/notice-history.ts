import { ApiError, type RestApi } from "@/protocol/rest";
import { useChatStore } from "./chat-store";

/**
 * Pi 的扩展消息事件不带持久条目 ID。单独补齐通知，避免推进 WS 的历史游标。
 */
export function createNoticeHistorySync(
  sessionId: string,
  api: RestApi,
  isCurrent: () => boolean,
) {
  let cursor: string | undefined;
  let dirty = false;
  let syncing = false;

  async function sync(): Promise<void> {
    if (syncing || !dirty || !isCurrent()) return;
    syncing = true;
    try {
      while (dirty && isCurrent()) {
        dirty = false;
        let since = cursor;
        let result;
        try {
          result = await api.getSessionEntries(sessionId, since);
        } catch (error) {
          if (!since || !(error instanceof ApiError) || error.status !== 404 || !isCurrent()) throw error;
          since = undefined;
          result = await api.getSessionEntries(sessionId);
        }
        if (!isCurrent()) return;
        useChatStore.getState().mergeCustomNotices(result.entries);
        cursor = result.entries.at(-1)?.id ?? since;
      }
    } catch {
      dirty = true;
    } finally {
      syncing = false;
    }
  }

  return {
    seed(entryId: string | null) {
      cursor ??= entryId ?? undefined;
    },
    request() {
      dirty = true;
      void sync();
    },
    sync,
  };
}

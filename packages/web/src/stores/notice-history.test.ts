import type { SessionEntry } from "@rspi/protocol";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, type RestApi } from "@/protocol/rest";
import { useChatStore } from "./chat-store.js";
import { createNoticeHistorySync } from "./notice-history.js";

function mockNoticeApi(getSessionEntries: RestApi["getSessionEntries"]): RestApi {
  return { getSessionEntries } as unknown as RestApi;
}

function noticeEntry(id: string, text: string): SessionEntry {
  return {
    type: "custom",
    customType: "rspi-notice",
    id,
    parentId: null,
    timestamp: "2026-12-05T00:00:00Z",
    data: { text, level: "info" },
  } as unknown as SessionEntry;
}

describe("notice-history sync", () => {
  beforeEach(() => {
    useChatStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("seed 仅设定初始 cursor，request 合并并发 sync 并递增 cursor", async () => {
    let callCount = 0;
    let resolveFirst!: (val: { entries: SessionEntry[]; leafId: string | null }) => void;
    const getSessionEntries = vi.fn(async (_sid: string, since?: string) => {
      callCount += 1;
      if (callCount === 1) {
        expect(since).toBe("e1");
        return new Promise<{ entries: SessionEntry[]; leafId: string | null }>((resolve) => {
          resolveFirst = resolve;
        });
      }
      expect(since).toBe("e2");
      return { entries: [noticeEntry("e3", "第三条通知")], leafId: null };
    });

    const mergeSpy = vi.spyOn(useChatStore.getState(), "mergeCustomNotices");
    const sync = createNoticeHistorySync("s1", mockNoticeApi(getSessionEntries), () => true);

    sync.seed("e1");
    sync.seed("e-ignored");

    // 尚未标记 dirty 时直接 sync 不应发请求
    await sync.sync();
    expect(getSessionEntries).not.toHaveBeenCalled();

    // 发起第一次请求，在途期间再次 request() 应合并为第二轮追平
    sync.request();
    sync.request();
    expect(getSessionEntries).toHaveBeenCalledTimes(1);

    resolveFirst({ entries: [noticeEntry("e2", "第二条通知")], leafId: null });
    await vi.waitFor(() => expect(getSessionEntries).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledTimes(2));
    expect(mergeSpy).toHaveBeenNthCalledWith(1, [expect.objectContaining({ id: "e2" })]);
    expect(mergeSpy).toHaveBeenNthCalledWith(2, [expect.objectContaining({ id: "e3" })]);
  });

  test("带 since 返回 404 时自动无 since 全量兜底一次，非 404 错误保留 dirty 并向上抛出", async () => {
    const getSessionEntries = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(404, "cursor expired"))
      .mockResolvedValueOnce({ entries: [noticeEntry("e10", "全量回补通知")] })
      .mockRejectedValueOnce(new ApiError(500, "boom"))
      .mockResolvedValueOnce({ entries: [noticeEntry("e11", "恢复后通知")] });

    const mergeSpy = vi.spyOn(useChatStore.getState(), "mergeCustomNotices");
    const sync = createNoticeHistorySync("s1", mockNoticeApi(getSessionEntries), () => true);
    sync.seed("stale-id");
    sync.request();

    await vi.waitFor(() => expect(mergeSpy).toHaveBeenCalledTimes(1));
    expect(getSessionEntries).toHaveBeenNthCalledWith(1, "s1", "stale-id");
    expect(getSessionEntries).toHaveBeenNthCalledWith(2, "s1");

    // 非 404 错误：保留 dirty 状态，下次 sync() 可继续重试成功
    sync.seed("e10");
    // dirty=true 通过 request() 设置，直接用 sync() 验证失败后 dirty 仍为 true
    sync.request();
    // wait for microtask inside request() -> void sync()
    await new Promise((r) => setTimeout(r, 0));
    expect(getSessionEntries).toHaveBeenCalledTimes(3);

    await sync.sync();
    expect(getSessionEntries).toHaveBeenCalledTimes(4);
    expect(getSessionEntries).toHaveBeenNthCalledWith(4, "s1", "e10");
    expect(mergeSpy).toHaveBeenCalledTimes(2);
  });

  test("isCurrent 为 false 时跳过请求并在在途返回后丢弃合并", async () => {
    let current = true;
    let resolveInFlight!: (val: { entries: SessionEntry[]; leafId: string | null }) => void;
    const getSessionEntries = vi.fn(
      () =>
        new Promise<{ entries: SessionEntry[]; leafId: string | null }>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    const mergeSpy = vi.spyOn(useChatStore.getState(), "mergeCustomNotices");
    const sync = createNoticeHistorySync("s1", mockNoticeApi(getSessionEntries), () => current);

    sync.request();
    expect(getSessionEntries).toHaveBeenCalledTimes(1);

    current = false;
    resolveInFlight({ entries: [noticeEntry("e-old", "过期会话通知")], leafId: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(mergeSpy).not.toHaveBeenCalled();

    sync.request();
    expect(getSessionEntries).toHaveBeenCalledTimes(1);
  });
});

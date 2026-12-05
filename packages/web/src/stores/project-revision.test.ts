import { describe, expect, test } from "vitest";
import {
  currentRevision,
  historyRevision,
  reconcileRecord,
  reconcileRows,
} from "./project-revision.js";

describe("project-revision", () => {
  test("historyRevision 始终生成 order=0 并安全解析合法/非法时间戳", () => {
    const valid = historyRevision("2026-12-05T12:00:00.000Z");
    expect(valid.order).toBe(0);
    expect(valid.historyTime).toBe(Date.parse("2026-12-05T12:00:00.000Z"));

    const invalid = historyRevision("not-a-timestamp");
    expect(invalid).toEqual({ order: 0, historyTime: 0 });
  });

  test("currentRevision 单调递增并严于 historyRevision", () => {
    const r1 = currentRevision();
    const r2 = currentRevision();
    expect(r1.order).toBeGreaterThan(0);
    expect(r2.order).toBeGreaterThan(r1.order);
  });

  test("reconcileRecord 按 order 与 historyTime 裁决并保护未打标快照", () => {
    const unstamped = { id: "a", value: "snapshot" };
    const histOld = historyRevision("2026-12-05T10:00:00.000Z");
    const histNew = historyRevision("2026-12-05T11:00:00.000Z");

    // order=0 历史条目不覆盖既有未打标快照
    expect(reconcileRecord(unstamped, { id: "a", value: "history" }, histOld)).toBe(unstamped);

    // 实时 revision (order > 0) 可覆盖未打标快照，且返回带新引用的浅拷贝
    const live1 = currentRevision();
    const live2 = currentRevision();
    const acceptedLive1 = reconcileRecord(unstamped, { id: "a", value: "live-1" }, live1);
    expect(acceptedLive1).toEqual({ id: "a", value: "live-1" });
    expect(acceptedLive1).not.toBe(unstamped);

    // 旧 history 或较低 order 不得回退较新 live 状态
    expect(reconcileRecord(acceptedLive1, { id: "a", value: "stale-hist" }, histNew)).toBe(
      acceptedLive1,
    );

    // 同为 order=0 时较新 historyTime 可覆盖较旧 historyTime，反之拒绝
    const fromHistNew = reconcileRecord(undefined, { id: "b", value: "newer" }, histNew);
    expect(reconcileRecord(fromHistNew, { id: "b", value: "older" }, histOld)).toBe(fromHistNew);
    expect(
      reconcileRecord(
        reconcileRecord(undefined, { id: "c", value: "older" }, histOld),
        { id: "c", value: "newer" },
        histNew,
      ),
    ).toEqual({ id: "c", value: "newer" });

    // 更高 order 实时 revision 接受更新
    expect(reconcileRecord(acceptedLive1, { id: "a", value: "live-2" }, live2)).toEqual({
      id: "a",
      value: "live-2",
    });
  });

  test("reconcileRows 逐行按 key 对账并保留未出现在 incoming 中的已有行", () => {
    const rev1 = currentRevision();
    const rev2 = currentRevision();

    const rowA = reconcileRecord(undefined, { id: "a", v: 2 }, rev2);
    const rowKeep = reconcileRecord(undefined, { id: "keep", v: 10 }, rev1);

    const result = reconcileRows(
      [rowA, rowKeep],
      [
        { id: "a", v: 1 }, // 较旧 rev1，不应覆盖 rev2
        { id: "new", v: 3 },
      ],
      (row) => row.id,
      rev1,
    );

    expect(result).toEqual([
      { id: "a", v: 2 },
      { id: "new", v: 3 },
      { id: "keep", v: 10 },
    ]);
  });
});

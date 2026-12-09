import { describe, expect, test } from "vitest";
import { currentRevision, historyRevision, reconcileRecord, reconcileRows } from "./project-revision.js";

describe("project-revision", () => {
  test("historyRevision 与 currentRevision 排序语义及 reconcileRecord/reconcileRows 裁决", () => {
    const histOld = historyRevision("2026-12-05T10:00:00.000Z");
    const histNew = historyRevision("2026-12-05T11:00:00.000Z");
    expect(histOld).toEqual({ order: 0, historyTime: Date.parse("2026-12-05T10:00:00.000Z") });
    expect(historyRevision("bad")).toEqual({ order: 0, historyTime: 0 });

    const live1 = currentRevision(), live2 = currentRevision();
    expect(live1.order).toBeGreaterThan(0);
    expect(live2.order).toBeGreaterThan(live1.order);

    const unstamped = { id: "a", value: "snapshot" };
    expect(reconcileRecord(unstamped, { id: "a", value: "history" }, histOld)).toBe(unstamped);

    const acc1 = reconcileRecord(unstamped, { id: "a", value: "live-1" }, live1);
    expect(acc1).toEqual({ id: "a", value: "live-1" });
    expect(acc1).not.toBe(unstamped);
    expect(reconcileRecord(acc1, { id: "a", value: "stale-hist" }, histNew)).toBe(acc1);
    expect(reconcileRecord(acc1, { id: "a", value: "live-2" }, live2)).toEqual({ id: "a", value: "live-2" });

    const fromHistNew = reconcileRecord(undefined, { id: "b", value: "newer" }, histNew);
    expect(reconcileRecord(fromHistNew, { id: "b", value: "older" }, histOld)).toBe(fromHistNew);
    expect(reconcileRecord(reconcileRecord(undefined, { id: "c", value: "older" }, histOld), { id: "c", value: "newer" }, histNew)).toEqual({ id: "c", value: "newer" });

    const rowA = reconcileRecord(undefined, { id: "a", v: 2 }, live2);
    const rowKeep = reconcileRecord(undefined, { id: "keep", v: 10 }, live1);
    expect(reconcileRows([rowA, rowKeep], [{ id: "a", v: 1 }, { id: "new", v: 3 }], (r) => r.id, live1))
      .toEqual([{ id: "a", v: 2 }, { id: "new", v: 3 }, { id: "keep", v: 10 }]);
  });
});

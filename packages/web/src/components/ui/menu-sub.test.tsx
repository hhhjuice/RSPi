import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CascadeMenu, SUBMENU_CLOSE_DELAY, SUBMENU_OPEN_DELAY, createSubmenuIntent, isPointInTriangle } from "./menu-sub";

describe("isPointInTriangle", () => {
  const a = { x: 0, y: 50 }, b = { x: 100, y: 0 }, c = { x: 100, y: 100 };
  it.each([
    [{ x: 50, y: 50 }, a, b, c, true],
    [{ x: 90, y: 10 }, a, b, c, true],
    [{ x: 10, y: 10 }, a, b, c, false],
    [{ x: 120, y: 50 }, a, b, c, false],
    [{ x: 5, y: 1 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, false],
    [{ x: 5, y: -1 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }, false],
  ])("point %o -> %s", (p, p1, p2, p3, expected) => {
    expect(isPointInTriangle(p, p1, p2, p3)).toBe(expected);
  });
  it("handles zero-area triangle without NaN", () => {
    expect(typeof isPointInTriangle({ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe("boolean");
  });
});

describe("createSubmenuIntent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const rightRect = { left: 208, right: 400, top: 0, bottom: 300 };
  const setup = (side: "right" | "left" | "top" = "right", rect = rightRect) => {
    const onChange = vi.fn();
    return { intent: createSubmenuIntent({ side, getSubmenuRect: () => rect, onChange }), onChange };
  };

  it("opens after openDelay and closes/cancels properly on leave/enter", () => {
    const { intent, onChange } = setup();
    intent.pointerMove("a", { x: 100, y: 20 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY - 1);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenLastCalledWith("a");

    intent.leaveMenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY / 2);
    intent.enterSubmenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY * 2);
    expect(intent.openId).toBe("a");

    intent.leaveMenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 1);
    expect(intent.openId).toBe("a");
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it.each([
    ["right" as const, rightRect, "a", { x: 150, y: 20 }, "c", { x: 170, y: 60 }, { x: 190, y: 90 }],
    ["top" as const, { left: 0, right: 280, top: 0, bottom: 192 }, "a", { x: 200, y: 310 }, "b", { x: 160, y: 260 }, { x: 140, y: 210 }],
    ["left" as const, { left: 10, right: 200, top: 0, bottom: 300 }, "b", { x: 300, y: 150 }, "a", { x: 240, y: 130 }, { x: 215, y: 120 }],
  ])("safe triangle holds submenu for side=%s until rest or enter", (side, rect, init, p0, next, p1, p2) => {
    const { intent, onChange } = setup(side, rect);
    intent.openNow(init);
    onChange.mockClear();
    intent.pointerMove(init, p0);
    intent.pointerMove(next, p1);
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY + 20);
    expect(intent.openId).toBe(init);
    intent.pointerMove(next, p2);
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 10);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    expect(onChange).toHaveBeenLastCalledWith(next);
  });

  it("switches at openDelay when moving away OR at zero pointer displacement (p === last)", () => {
    const { intent, onChange } = setup();
    intent.openNow("a");
    intent.pointerMove("a", { x: 150, y: 20 });
    intent.pointerMove("b", { x: 60, y: 60 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY);
    expect(onChange).toHaveBeenLastCalledWith("b");

    // 0px 静止坐标不应触发安全三角长延时
    intent.pointerMove("b", { x: 150, y: 60 });
    intent.pointerMove("c", { x: 150, y: 60 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY);
    expect(onChange).toHaveBeenLastCalledWith("c");
  });
});

describe("CascadeMenu", () => {
  it("supports click, keyboard navigation/wrap, leaf selection, and scroll offset sync", () => {
    const onPick = vi.fn();
    render(
      <CascadeMenu
        aria-label="测试菜单"
        items={[
          {
            id: "p1", label: "提供商一", submenuLabel: "提供商一 模型", childRole: "menuitemradio",
            children: [
              { id: "m1", label: "模型 A", checked: true, onSelect: () => onPick("m1") },
              { id: "m2", label: "模型 B", onSelect: () => onPick("m2") },
            ],
          },
          { id: "manage", label: "管理", onSelect: () => onPick("manage") },
        ]}
      />,
    );
    const rootMenu = screen.getByRole("menu", { name: "测试菜单" });
    const trigger = screen.getByRole("menuitem", { name: /提供商一/ });
    const manage = screen.getByRole("menuitem", { name: "管理" });
    Object.defineProperty(trigger, "offsetTop", { configurable: true, value: 120 });
    let scrollTop = 40;
    Object.defineProperty(rootMenu, "scrollTop", { configurable: true, get: () => scrollTop, set: (v) => { scrollTop = v; } });

    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const sub = screen.getByRole("menu", { name: "提供商一 模型" });
    expect(sub.style.top).toBe("72px");
    scrollTop = 70;
    fireEvent.scroll(rootMenu);
    expect(sub.style.top).toBe("42px");

    const leafA = screen.getByRole("menuitemradio", { name: "模型 A" });
    const leafB = screen.getByRole("menuitemradio", { name: "模型 B" });
    expect(leafA).toHaveAttribute("aria-checked", "true");
    fireEvent.click(leafB);
    expect(onPick).toHaveBeenCalledWith("m2");

    fireEvent.keyDown(leafB, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "提供商一 模型" })).toBeNull();

    // 根菜单与子菜单 ArrowUp/ArrowDown 循环焦点
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(document.activeElement).toBe(manage);
    fireEvent.keyDown(manage, { key: "ArrowDown" });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const l1 = screen.getByRole("menuitemradio", { name: "模型 A" });
    const l2 = screen.getByRole("menuitemradio", { name: "模型 B" });
    expect(document.activeElement).toBe(l1);
    fireEvent.keyDown(l1, { key: "ArrowUp" });
    expect(document.activeElement).toBe(l2);
    fireEvent.keyDown(l2, { key: "ArrowDown" });
    expect(document.activeElement).toBe(l1);
  });
});

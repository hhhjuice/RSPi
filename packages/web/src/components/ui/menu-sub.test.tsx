import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CascadeMenu,
  SUBMENU_CLOSE_DELAY,
  SUBMENU_OPEN_DELAY,
  createSubmenuIntent,
  isPointInTriangle,
} from "./menu-sub";

describe("isPointInTriangle", () => {
  const a = { x: 0, y: 50 };
  const b = { x: 100, y: 0 };
  const c = { x: 100, y: 100 };
  it("detects inside and outside points", () => {
    expect(isPointInTriangle({ x: 50, y: 50 }, a, b, c)).toBe(true);
    expect(isPointInTriangle({ x: 90, y: 10 }, a, b, c)).toBe(true);
    expect(isPointInTriangle({ x: 10, y: 10 }, a, b, c)).toBe(false);
    expect(isPointInTriangle({ x: 120, y: 50 }, a, b, c)).toBe(false);
  });

  it("handles degenerate collinear and zero-area triangles without NaN issues", () => {
    expect(
      isPointInTriangle({ x: 5, y: 1 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }),
    ).toBe(false);
    expect(
      isPointInTriangle({ x: 5, y: -1 }, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }),
    ).toBe(false);
    expect(
      typeof isPointInTriangle({ x: 1, y: 1 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }),
    ).toBe("boolean");
  });
});

describe("createSubmenuIntent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // 父菜单 x∈[0,200]，子菜单 B 位于右侧 x∈[208,400]，y∈[0,300]
  const submenuRect = { left: 208, right: 400, top: 0, bottom: 300 };

  function setup() {
    const onChange = vi.fn();
    const intent = createSubmenuIntent({ getSubmenuRect: () => submenuRect, onChange });
    return { intent, onChange };
  }

  it("opens after the open delay, not immediately", () => {
    const { intent, onChange } = setup();
    intent.pointerMove("a", { x: 100, y: 20 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY - 1);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenLastCalledWith("a");
  });

  it("keeps submenu B open while moving diagonally through the safe triangle", () => {
    const { intent, onChange } = setup();
    intent.openNow("a");
    onChange.mockClear();
    intent.pointerMove("a", { x: 150, y: 20 });
    // 斜向右下穿过父项 c（仍在三角形内）
    intent.pointerMove("c", { x: 170, y: 60 });
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 10);
    intent.pointerMove("c", { x: 190, y: 90 });
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 10);
    expect(onChange).not.toHaveBeenCalled();
    intent.enterSubmenu();
    vi.advanceTimersByTime(1000);
    expect(intent.openId).toBe("a");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a stacked submenu open while moving up through another parent row", () => {
    const intent = createSubmenuIntent({
      side: "top",
      getSubmenuRect: () => ({ left: 0, right: 280, top: 0, bottom: 192 }),
      onChange: vi.fn(),
    });
    intent.openNow("a");
    intent.pointerMove("a", { x: 200, y: 310 });
    intent.pointerMove("b", { x: 160, y: 260 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY);
    expect(intent.openId).toBe("a");
    intent.enterSubmenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY);
    expect(intent.openId).toBe("a");
  });

  it("switches after the pointer rests on another item inside the triangle", () => {
    const { intent, onChange } = setup();
    intent.openNow("a");
    intent.pointerMove("a", { x: 150, y: 20 });
    intent.pointerMove("c", { x: 170, y: 60 });
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY);
    expect(onChange).toHaveBeenLastCalledWith("c");
  });

  it("switches quickly when moving away from the submenu (outside the triangle)", () => {
    const { intent, onChange } = setup();
    intent.openNow("a");
    intent.pointerMove("a", { x: 150, y: 20 });
    // 向左下移动，远离子菜单
    intent.pointerMove("b", { x: 60, y: 60 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY);
    expect(onChange).toHaveBeenLastCalledWith("b");
  });

  it("closes after the close delay when leaving the whole menu", () => {
    const { intent, onChange } = setup();
    intent.openNow("a");
    intent.leaveMenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY - 1);
    expect(intent.openId).toBe("a");
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("cancels pending close when re-entering the submenu", () => {
    const { intent } = setup();
    intent.openNow("a");
    intent.leaveMenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY / 2);
    intent.enterSubmenu();
    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY * 2);
    expect(intent.openId).toBe("a");
  });

  it("supports side=left safe triangle toward the right edge of left submenu", () => {
    const onChange = vi.fn();
    const leftSubmenuRect = { left: 10, right: 200, top: 0, bottom: 300 };
    const intent = createSubmenuIntent({
      side: "left",
      getSubmenuRect: () => leftSubmenuRect,
      onChange,
    });
    intent.openNow("b");
    expect(onChange).toHaveBeenLastCalledWith("b");

    intent.pointerMove("b", { x: 300, y: 150 });
    intent.pointerMove("a", { x: 240, y: 130 });
    vi.advanceTimersByTime(SUBMENU_OPEN_DELAY + 20);
    expect(onChange).toHaveBeenLastCalledWith("b");

    vi.advanceTimersByTime(SUBMENU_CLOSE_DELAY);
    expect(onChange).toHaveBeenLastCalledWith("a");
  });
});

describe("CascadeMenu", () => {
  it("opens submenu by click and keyboard, selects a leaf, and returns with ArrowLeft", () => {
    const onPick = vi.fn();
    render(
      <CascadeMenu
        aria-label="测试菜单"
        items={[
          {
            id: "p1",
            label: "提供商一",
            submenuLabel: "提供商一 模型",
            childRole: "menuitemradio",
            children: [
              { id: "m1", label: "模型 A", checked: true, onSelect: () => onPick("m1") },
              { id: "m2", label: "模型 B", onSelect: () => onPick("m2") },
            ],
          },
          { id: "manage", label: "管理", onSelect: () => onPick("manage") },
        ]}
      />,
    );

    const trigger = screen.getByRole("menuitem", { name: /提供商一/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitemradio", { name: "模型 A" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "模型 B" }));
    expect(onPick).toHaveBeenCalledWith("m2");

    fireEvent.keyDown(screen.getByRole("menuitemradio", { name: "模型 B" }), { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "提供商一 模型" })).not.toBeInTheDocument();

    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    expect(screen.getByRole("menu", { name: "提供商一 模型" })).toBeInTheDocument();
  });

  it("subtracts root scrollTop and updates submenu top offset on scroll", () => {
    render(
      <CascadeMenu
        aria-label="滚动模型列表"
        items={[
          {
            id: "p1",
            label: "提供商一",
            submenuLabel: "提供商一 模型",
            children: [{ id: "m1", label: "模型 A", checked: false, onSelect: vi.fn() }],
          },
        ]}
      />,
    );

    const rootMenu = screen.getByRole("menu", { name: "滚动模型列表" });
    const trigger = screen.getByRole("menuitem", { name: "提供商一" });
    Object.defineProperty(trigger, "offsetTop", { configurable: true, value: 120 });
    let scrollTop = 40;
    Object.defineProperty(rootMenu, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v) => {
        scrollTop = v;
      },
    });

    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const submenu = screen.getByRole("menu", { name: "提供商一 模型" });
    expect(submenu.style.top).toBe("72px");

    scrollTop = 70;
    fireEvent.scroll(rootMenu);
    expect(submenu.style.top).toBe("42px");
  });

  it("wraps focus with ArrowDown and ArrowUp on both root and leaf menus", () => {
    render(
      <CascadeMenu
        aria-label="循环导航菜单"
        items={[
          {
            id: "p1",
            label: "组一",
            childRole: "menuitemradio",
            submenuLabel: "组一 子菜单",
            children: [
              { id: "m1", label: "子项 1", checked: false, onSelect: vi.fn() },
              { id: "m2", label: "子项 2", checked: false, onSelect: vi.fn() },
            ],
          },
          { id: "p2", label: "组二", onSelect: vi.fn() },
        ]}
      />,
    );

    const firstRoot = screen.getByRole("menuitem", { name: "组一" });
    const secondRoot = screen.getByRole("menuitem", { name: "组二" });
    act(() => firstRoot.focus());
    fireEvent.keyDown(firstRoot, { key: "ArrowUp" });
    expect(document.activeElement).toBe(secondRoot);
    fireEvent.keyDown(secondRoot, { key: "ArrowDown" });
    expect(document.activeElement).toBe(firstRoot);

    fireEvent.keyDown(firstRoot, { key: "ArrowRight" });
    const leaf1 = screen.getByRole("menuitemradio", { name: "子项 1" });
    const leaf2 = screen.getByRole("menuitemradio", { name: "子项 2" });
    expect(document.activeElement).toBe(leaf1);
    fireEvent.keyDown(leaf1, { key: "ArrowUp" });
    expect(document.activeElement).toBe(leaf2);
    fireEvent.keyDown(leaf2, { key: "ArrowDown" });
    expect(document.activeElement).toBe(leaf1);
  });
});

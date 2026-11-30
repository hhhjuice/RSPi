import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { isExposedBackdropTarget, OceanBackdrop } from "./ocean-backdrop";
import * as rendererModule from "./renderer";

describe("OceanBackdrop", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAppearanceStore.setState({
      theme: "light",
      motion: "full",
      resolvedTheme: "light",
      autoDegraded: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("jsdom 下拿不到 WebGL 时安全挂载且不抛出异常", () => {
    render(<OceanBackdrop stage="welcome" />);
    const canvas = screen.getByTestId("ocean-backdrop");
    expect(canvas).toBeInTheDocument();
    expect(canvas).toHaveAttribute("data-mode", "static");
  });

  test("motion 为 off 时不挂载背景画布", () => {
    useAppearanceStore.getState().setMotion("off");
    render(<OceanBackdrop stage="welcome" />);
    expect(screen.queryByTestId("ocean-backdrop")).not.toBeInTheDocument();
  });

  test("点击 [data-glass] 内部不生成涟漪，点击裸露背景缝隙会生成涟漪", () => {
    vi.spyOn(rendererModule, "createOceanRenderer").mockReturnValue({
      isWebGL: true,
      setField: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
    });

    const onRipple = vi.fn();
    render(
      <div data-testid="exposed-gap">
        <OceanBackdrop stage="welcome" onRippleSpawn={onRipple} />
        <div data-glass="" data-testid="glass-card">
          <button type="button">面板内按钮</button>
        </div>
      </div>,
    );

    const glassBtn = screen.getByRole("button", { name: "面板内按钮" });
    const gap = screen.getByTestId("exposed-gap");

    expect(isExposedBackdropTarget(glassBtn)).toBe(false);
    expect(isExposedBackdropTarget(gap)).toBe(true);

    // 点击玻璃面板内部按钮：不触发涟漪
    fireEvent.pointerDown(glassBtn, { clientX: 100, clientY: 120 });
    expect(onRipple).not.toHaveBeenCalled();

    // 点击裸露缝隙：触发涟漪
    fireEvent.pointerDown(gap, { clientX: 320, clientY: 240 });
    expect(onRipple).toHaveBeenCalledTimes(1);
    expect(onRipple).toHaveBeenCalledWith(320, 240, 1);
  });
});

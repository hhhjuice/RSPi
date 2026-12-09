import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { OceanBackdrop } from "./ocean-backdrop";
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

  test("motion 为 static 时渲染静态粒子地图，主题切换后立刻重绘", () => {
    const renderSpy = vi.fn();
    vi.spyOn(rendererModule, "createOceanRenderer").mockReturnValue({
      isWebGL: true,
      setField: vi.fn(),
      resize: vi.fn(),
      render: renderSpy,
      dispose: vi.fn(),
    });
    useAppearanceStore.getState().setMotion("static");

    render(<OceanBackdrop stage="welcome" />);
    const canvas = screen.getByTestId("ocean-backdrop");
    expect(canvas).toHaveAttribute("data-mode", "static");
    const initialCalls = renderSpy.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);

    act(() => {
      useAppearanceStore.getState().setTheme("dark");
    });
    expect(renderSpy.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  test("webglcontextlost 阻止默认并回退 static；webglcontextrestored 成功恢复动画模式，失败降级 Canvas2D", () => {
    const renderer = {
      isWebGL: true,
      setField: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      restore: vi.fn(() => true),
      dispose: vi.fn(),
    };
    const canvas2dFallback = {
      isWebGL: false,
      setField: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
    };
    const createSpy = vi
      .spyOn(rendererModule, "createOceanRenderer")
      .mockReturnValueOnce(renderer)
      .mockReturnValueOnce(renderer)
      .mockReturnValueOnce(canvas2dFallback);

    const { unmount } = render(<OceanBackdrop stage="welcome" />);
    const canvas = screen.getByTestId("ocean-backdrop");
    expect(canvas).toHaveAttribute("data-mode", "animate");

    const lostEvent = new Event("webglcontextlost", { cancelable: true });
    fireEvent(canvas, lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(canvas).toHaveAttribute("data-mode", "static");

    // 恢复成功：重新 resize/field 并恢复 animate
    renderer.resize.mockClear();
    fireEvent(canvas, new Event("webglcontextrestored"));
    expect(renderer.restore).toHaveBeenCalledTimes(1);
    expect(renderer.resize).toHaveBeenCalled();
    expect(canvas).toHaveAttribute("data-mode", "animate");

    unmount();
    expect(renderer.dispose).toHaveBeenCalledTimes(1);

    // 恢复失败场景：应降级以 preferCanvas2D: true 重建渲染器
    renderer.restore.mockReturnValueOnce(false);
    render(<OceanBackdrop stage="welcome" />);
    const canvas2 = screen.getByTestId("ocean-backdrop");
    fireEvent(canvas2, new Event("webglcontextlost", { cancelable: true }));
    fireEvent(canvas2, new Event("webglcontextrestored"));
    expect(createSpy).toHaveBeenLastCalledWith(canvas2, { preferCanvas2D: true });
    expect(canvas2).toHaveAttribute("data-mode", "static");
  });
});

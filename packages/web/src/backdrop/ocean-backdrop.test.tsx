import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { useSessionStore } from "@/stores/session-store";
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

  test("会话从 running 结束时触发完成涟漪", () => {
    const renderSpy = vi.fn();
    vi.spyOn(rendererModule, "createOceanRenderer").mockReturnValue({
      isWebGL: true,
      setField: vi.fn(),
      resize: vi.fn(),
      render: renderSpy,
      dispose: vi.fn(),
    });
    const onRipple = vi.fn();
    useSessionStore.setState({ sessionState: { status: "running", pendingUiCount: 0 } });

    render(<OceanBackdrop stage="welcome" onRippleSpawn={onRipple} />);
    expect(renderSpy).toHaveBeenCalled();

    act(() => {
      useSessionStore.setState({ sessionState: { status: "idle", pendingUiCount: 0 } });
    });
    expect(onRipple).toHaveBeenCalledTimes(1);
    useSessionStore.getState().dispose();
  });
});

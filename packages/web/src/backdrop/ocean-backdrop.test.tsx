import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useAppearanceStore } from "@/stores/appearance-store";
import { useChatStore } from "@/stores/chat-store";
import { OceanBackdrop } from "./ocean-backdrop";
import * as rendererModule from "./renderer";

const makeRenderer = (isWebGL: boolean) => ({ isWebGL, setField: vi.fn(), resize: vi.fn(), render: vi.fn(), dispose: vi.fn() });

describe("OceanBackdrop", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useChatStore.getState().reset();
    useAppearanceStore.setState({ theme: "light", motion: "full", resolvedTheme: "light", autoDegraded: false });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  test("jsdom 无 WebGL 时安全挂载；motion=off 不渲染；motion=static 响应主题切换重绘；工作台流式暂停", () => {
    const first = render(<OceanBackdrop stage="welcome" />);
    expect(screen.getByTestId("ocean-backdrop")).toHaveAttribute("data-mode", "static");
    first.unmount();

    const r = makeRenderer(true);
    vi.spyOn(rendererModule, "createOceanRenderer").mockReturnValue(r);
    useAppearanceStore.getState().setMotion("static");
    const { rerender } = render(<OceanBackdrop stage="welcome" />);
    expect(screen.getByTestId("ocean-backdrop")).toHaveAttribute("data-mode", "static");
    const calls = r.render.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    act(() => useAppearanceStore.getState().setTheme("dark"));
    expect(r.render.mock.calls.length).toBeGreaterThan(calls);

    act(() => { useAppearanceStore.getState().setMotion("full"); useChatStore.setState({ streamingMessageId: "m1" }); });
    rerender(<OceanBackdrop stage="workspace" />);
    expect(screen.getByTestId("ocean-backdrop")).toHaveAttribute("data-mode", "paused");

    act(() => useAppearanceStore.getState().setMotion("off"));
    expect(screen.queryByTestId("ocean-backdrop")).not.toBeInTheDocument();
  });

  test("静态画布和流式暂停期间换色会重绘，不重建粒子场", () => {
    const r = makeRenderer(true);
    vi.spyOn(rendererModule, "createOceanRenderer").mockReturnValue(r);
    const read = vi.spyOn(rendererModule, "readPaletteFromDocument");
    useAppearanceStore.getState().setMotion("static");
    render(<OceanBackdrop stage="workspace" />);
    const palette = rendererModule.readPaletteFromDocument(false);
    palette.glow = [0, 1, 0];
    read.mockReturnValue(palette);
    r.render.mockClear();
    act(() => useAppearanceStore.getState().setAccent("teal"));
    expect(r.render).toHaveBeenCalledWith(expect.objectContaining({ palette }));

    act(() => { useAppearanceStore.getState().setMotion("full"); useChatStore.setState({ streamingMessageId: "m1" }); });
    r.render.mockClear();
    r.setField.mockClear();
    act(() => useAppearanceStore.getState().setAccent("graphite"));
    expect(r.render).toHaveBeenCalledTimes(1);
    expect(r.setField).not.toHaveBeenCalled();
  });

  test("WebGL 初始化失败或上下文丢失恢复失败时卸载旧画布并挂载新 canvas 降级 2D", () => {
    vi.useFakeTimers();
    const r2d = makeRenderer(false);
    const createSpy = vi.spyOn(rendererModule, "createOceanRenderer")
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(r2d);

    const { unmount } = render(<OceanBackdrop stage="welcome" />);
    expect(createSpy).toHaveBeenCalledTimes(2);
    const [firstCanvas, firstOpts] = createSpy.mock.calls[0];
    const [secondCanvas, secondOpts] = createSpy.mock.calls[1];
    expect(firstOpts?.preferCanvas2D).toBeUndefined();
    expect(secondOpts?.preferCanvas2D).toBe(true);
    expect(secondCanvas).not.toBe(firstCanvas);
    expect(screen.getByTestId("ocean-backdrop")).toHaveAttribute("data-mode", "static");
    unmount();

    // 上下文丢失后成功恢复 -> 保持原画布动画；再次丢失且 1500ms 未恢复 -> 切换新画布 2D
    let hooks: rendererModule.CreateOceanRendererOptions | undefined;
    const rgl = makeRenderer(true);
    createSpy.mockReset()
      .mockImplementationOnce((_c, opt) => { hooks = opt; return rgl; })
      .mockReturnValueOnce(r2d);
    const view = render(<OceanBackdrop stage="welcome" />);
    const glCanvas = screen.getByTestId("ocean-backdrop");
    expect(glCanvas).toHaveAttribute("data-mode", "animate");

    act(() => hooks?.onContextLost?.());
    expect(glCanvas).toHaveAttribute("data-mode", "static");
    rgl.resize.mockClear();
    act(() => hooks?.onContextRestored?.(true));
    expect(rgl.resize).toHaveBeenCalled();
    expect(glCanvas).toHaveAttribute("data-mode", "animate");

    act(() => { hooks?.onContextLost?.(); vi.advanceTimersByTime(1500); });
    const swappedCanvas = screen.getByTestId("ocean-backdrop");
    expect(swappedCanvas).not.toBe(glCanvas);
    expect(createSpy).toHaveBeenLastCalledWith(swappedCanvas, expect.objectContaining({ preferCanvas2D: true }));
    expect(swappedCanvas).toHaveAttribute("data-mode", "static");
    view.unmount();
  });
});

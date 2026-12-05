import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ParticleField } from "./particle-field.js";
import { fitCover } from "./projection.js";
import {
  createOceanRenderer,
  parseCssColor,
  readPaletteFromDocument,
  type RenderFrameState,
} from "./renderer.js";

function makeField(count = 2): ParticleField {
  const buffer = new Float32Array(count * 4);
  buffer[0] = 116.4;
  buffer[1] = 39.9;
  buffer[2] = 1; // land
  buffer[3] = 0.2;
  if (count > 1) {
    buffer[4] = -120;
    buffer[5] = -10;
    buffer[6] = 0; // ocean
    buffer[7] = 0.8;
  }
  return {
    buffer,
    count,
    landCount: 1,
    oceanCount: Math.max(0, count - 1),
  };
}

function makeFrame(): RenderFrameState {
  return {
    timeSec: 1.5,
    driftDeg: 2,
    breath: 0.4,
    subsolar: { lonDeg: 100, latDeg: 15 },
    ripples: new Float32Array(16),
    footprints: new Float32Array([115, 39, 117, 41]),
    footprintCount: 1,
    fit: fitCover(800, 600),
    dpr: 2,
    palette: {
      land: [0.2, 0.3, 0.4],
      ocean: [0.1, 0.2, 0.3],
      primary: [0.05, 0.5, 0.6],
      ripple: [0.05, 0.5, 0.6],
      isDark: false,
    },
  };
}

function createMockWebGL2Context(overrides: Partial<Record<string, unknown>> = {}) {
  let lost = false;
  const program = { id: "prog" };
  const vao = { id: "vao" };
  const vbo = { id: "vbo" };

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    POINTS: 0x0000,
    createShader: vi.fn((type: number) => ({ type })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => program),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    deleteProgram: vi.fn(),
    getUniformLocation: vi.fn((_p: unknown, name: string) => ({ name })),
    isContextLost: vi.fn(() => lost),
    createVertexArray: vi.fn(() => vao),
    createBuffer: vi.fn(() => vbo),
    deleteVertexArray: vi.fn(),
    deleteBuffer: vi.fn(),
    bindVertexArray: vi.fn(),
    bindBuffer: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    bufferData: vi.fn(),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    enable: vi.fn(),
    blendFunc: vi.fn(),
    useProgram: vi.fn(),
    uniform2f: vi.fn(),
    uniform1f: vi.fn(),
    uniform4fv: vi.fn(),
    uniform1i: vi.fn(),
    uniform3fv: vi.fn(),
    drawArrays: vi.fn(),
    _setLost(value: boolean) {
      lost = value;
    },
    ...overrides,
  };

  return gl;
}

function createMock2DContext() {
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
  };
}

describe("backdrop/renderer", () => {
  beforeEach(() => {
    document.documentElement.style.cssText = "";
  });

  afterEach(() => {
    document.documentElement.style.cssText = "";
    vi.restoreAllMocks();
  });

  test("parseCssColor 解析 #rgb/#rrggbb、rgb()/rgba() 并在非法输入时返回 fallback", () => {
    const fallback: [number, number, number] = [0.25, 0.5, 0.75];

    expect(parseCssColor("#f08", fallback)).toEqual([1, 0, 0x88 / 255]);
    expect(parseCssColor("  #336699 ", fallback)).toEqual([0x33 / 255, 0x66 / 255, 0x99 / 255]);
    expect(parseCssColor("rgb(255, 127.5, 0)", fallback)).toEqual([1, 0.5, 0]);
    expect(parseCssColor("rgba(51, 102, 153, 0.4)", fallback)).toEqual([51 / 255, 102 / 255, 153 / 255]);
    expect(parseCssColor("oklch(0.6 0.1 200)", fallback)).toEqual(fallback);
    expect(parseCssColor("#12", fallback)).toEqual(fallback);
  });

  test("readPaletteFromDocument 读取自定义 CSS 变量并按主题回退默认值", () => {
    document.documentElement.style.setProperty("--particle-land", "#ff0000");
    document.documentElement.style.setProperty("--particle-ocean", "rgb(0, 255, 0)");
    document.documentElement.style.setProperty("--primary", "invalid-color");

    const light = readPaletteFromDocument(false);
    expect(light.land).toEqual([1, 0, 0]);
    expect(light.ocean).toEqual([0, 1, 0]);
    expect(light.primary).toEqual([0.055, 0.486, 0.604]);
    expect(light.isDark).toBe(false);

    document.documentElement.style.cssText = "";
    const dark = readPaletteFromDocument(true);
    expect(dark.land).toEqual([0.8, 0.9, 0.94]);
    expect(dark.ocean).toEqual([0.14, 0.28, 0.37]);
    expect(dark.primary).toEqual([0.37, 0.83, 0.88]);
    expect(dark.isDark).toBe(true);
  });

  test("WebGL2 着色器编译/链接失败时自动降级到 Canvas2D 静态渲染", () => {
    const canvas = document.createElement("canvas");
    const ctx2d = createMock2DContext();
    const failingGl = createMockWebGL2Context({
      getShaderParameter: vi.fn(() => false),
    });

    vi.spyOn(canvas, "getContext").mockImplementation(((kind: string) => {
      if (kind === "webgl2") return failingGl as unknown as WebGL2RenderingContext;
      if (kind === "2d") return ctx2d as unknown as CanvasRenderingContext2D;
      return null;
    }) as HTMLCanvasElement["getContext"]);

    const renderer = createOceanRenderer(canvas);
    expect(renderer).not.toBeNull();
    expect(renderer!.isWebGL).toBe(false);
    expect(failingGl.deleteShader).toHaveBeenCalled();

    renderer!.setField(makeField(2));
    renderer!.resize(800, 600, 2);
    expect(ctx2d.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    renderer!.render(makeFrame());
    expect(ctx2d.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
    expect(ctx2d.fillRect).toHaveBeenCalledTimes(2);
    renderer!.dispose();
  });

  test("WebGL2 不可用且无 2D 上下文时返回 null", () => {
    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue(null);
    expect(createOceanRenderer(canvas)).toBeNull();
  });

  test("WebGL2 渲染生命周期、webglcontextlost/restored 事件与 dispose 资源释放", () => {
    const canvas = document.createElement("canvas");
    const gl = createMockWebGL2Context();

    vi.spyOn(canvas, "getContext").mockImplementation(((kind: string) => {
      if (kind === "webgl2") return gl as unknown as WebGL2RenderingContext;
      return null;
    }) as HTMLCanvasElement["getContext"]);

    const renderer = createOceanRenderer(canvas)!;
    expect(renderer.isWebGL).toBe(true);

    const field = makeField(2);
    renderer.resize(800, 600, 2);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1200);
    expect(gl.viewport).toHaveBeenCalledWith(0, 0, 1600, 1200);

    renderer.setField(field);
    expect(gl.bufferData).toHaveBeenCalledWith(gl.ARRAY_BUFFER, field.buffer, gl.STATIC_DRAW);

    renderer.render(makeFrame());
    expect(gl.useProgram).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.POINTS, 0, 2);

    // 模拟 webglcontextlost：阻止默认行为并跳过后续渲染调用
    gl._setLost(true);
    const lostEvent = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);

    gl.drawArrays.mockClear();
    renderer.render(makeFrame());
    expect(gl.drawArrays).not.toHaveBeenCalled();

    // 模拟 webglcontextrestored：重新创建 GL 资源并恢复缓存的粒子场与视口
    gl._setLost(false);
    gl.bufferData.mockClear();
    gl.viewport.mockClear();
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(gl.bufferData).toHaveBeenCalledWith(gl.ARRAY_BUFFER, field.buffer, gl.STATIC_DRAW);
    expect(gl.viewport).toHaveBeenCalledWith(0, 0, 1600, 1200);

    renderer.render(makeFrame());
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.POINTS, 0, 2);

    // dispose 后在未丢上下文时清理 GL 对象，并移除事件监听（幂等）
    const removeSpy = vi.spyOn(canvas, "removeEventListener");
    renderer.dispose();
    renderer.dispose();
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(gl.deleteVertexArray).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith("webglcontextlost", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("webglcontextrestored", expect.any(Function));
  });
});

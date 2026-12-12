import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PARTICLE_STRIDE, type ParticleField } from "./particle-field.js";
import { fitCover, latDegToMillerY } from "./projection.js";
import { blendPalette, createOceanRenderer, parseCssColor, readPaletteFromDocument, type RenderFrameState } from "./renderer.js";
import { lonLatToUnitSphere } from "./solar.js";

function makeField(count = 2): ParticleField {
  const buffer = new Float32Array(count * PARTICLE_STRIDE);
  const put = (i: number, lon: number, lat: number, kind: number) => {
    const b = i * PARTICLE_STRIDE, [ux, uy, uz] = lonLatToUnitSphere(lon, lat);
    buffer[b] = lon; buffer[b + 1] = latDegToMillerY(lat);
    buffer[b + 2] = ux; buffer[b + 3] = uy; buffer[b + 4] = uz; buffer[b + 5] = kind;
  };
  put(0, 116.4, 39.9, 1);
  if (count > 1) put(1, -120, -10, 0);
  return { buffer, count, landCount: 1, oceanCount: Math.max(0, count - 1) };
}

const makeFrame = (): RenderFrameState => ({
  driftDeg: 2, subsolar: { lonDeg: 100, latDeg: 15 }, fit: fitCover(800, 600), dpr: 2,
  palette: { land: [0.2, 0.3, 0.4], ocean: [0.1, 0.2, 0.3], glow: [0.4, 0.8, 0.6], isDark: false },
});

function createMockWebGL2(overrides: Record<string, unknown> = {}) {
  let lost = false;
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, FLOAT: 0x1406, COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, POINTS: 0,
    createShader: vi.fn((type: number) => ({ type })), shaderSource: vi.fn(), compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true), deleteShader: vi.fn(), createProgram: vi.fn(() => ({ id: "p" })),
    attachShader: vi.fn(), linkProgram: vi.fn(), getProgramParameter: vi.fn(() => true), deleteProgram: vi.fn(),
    getUniformLocation: vi.fn((_p: unknown, name: string) => ({ name })), isContextLost: vi.fn(() => lost),
    createVertexArray: vi.fn(() => ({ id: "vao" })), createBuffer: vi.fn(() => ({ id: "vbo" })),
    deleteVertexArray: vi.fn(), deleteBuffer: vi.fn(), bindVertexArray: vi.fn(), bindBuffer: vi.fn(),
    enableVertexAttribArray: vi.fn(), vertexAttribPointer: vi.fn(), bufferData: vi.fn(), viewport: vi.fn(),
    clearColor: vi.fn(), clear: vi.fn(), enable: vi.fn(), blendFunc: vi.fn(), useProgram: vi.fn(),
    uniform2f: vi.fn(), uniform1f: vi.fn(), uniform3fv: vi.fn(), drawArrays: vi.fn(),
    _setLost(v: boolean) { lost = v; },
    ...overrides,
  };
}

describe("backdrop/renderer", () => {
  beforeEach(() => { document.documentElement.style.cssText = ""; });
  afterEach(() => { document.documentElement.style.cssText = ""; vi.restoreAllMocks(); });

  test("parseCssColor 与 readPaletteFromDocument 正确解析 CSS 颜色并按主题回退", () => {
    const fb: [number, number, number] = [0.25, 0.5, 0.75];
    expect(parseCssColor("#f08", fb)).toEqual([1, 0, 0x88 / 255]);
    expect(parseCssColor("  #336699 ", fb)).toEqual([0x33 / 255, 0x66 / 255, 0x99 / 255]);
    expect(parseCssColor("rgb(255, 127.5, 0)", fb)).toEqual([1, 0.5, 0]);
    expect(parseCssColor("rgba(51, 102, 153, 0.4)", fb)).toEqual([51 / 255, 102 / 255, 153 / 255]);
    expect(parseCssColor("oklch(0.6 0.1 200)", fb)).toEqual(fb);
    expect(parseCssColor("#12", fb)).toEqual(fb);

    document.documentElement.style.setProperty("--particle-land", "#ff0000");
    document.documentElement.style.setProperty("--particle-ocean", "rgb(0, 255, 0)");
    document.documentElement.style.setProperty("--particle-glow", "#ff00ff");
    expect(readPaletteFromDocument(false)).toEqual({ land: [1, 0, 0], ocean: [0, 1, 0], glow: [1, 0, 1], isDark: false });
    document.documentElement.style.cssText = "";
    expect(readPaletteFromDocument(false)).toEqual({ land: [0.25, 0.26, 0.29], ocean: [0.62, 0.64, 0.67], glow: [0.22, 0.74, 0.97], isDark: false });
    expect(readPaletteFromDocument(true)).toEqual({ land: [0.8, 0.9, 0.94], ocean: [0.14, 0.28, 0.37], glow: [0.22, 0.74, 0.97], isDark: true });
  });

  test("陆地、海洋和指针高光同步渐变", () => {
    const from = makeFrame().palette, to = makeFrame().palette;
    from.land = from.ocean = from.glow = [1, 0, 0];
    to.land = to.ocean = to.glow = [0, 1, 0];
    const mid = [0.5, 0.5, 0];
    expect(blendPalette(from, to, 0.5)).toEqual({ land: mid, ocean: mid, glow: mid, isDark: false });
    expect(blendPalette(from, to, 1)).toEqual(to);
  });

  test("WHATWG 上下文隔离：WebGL2 着色器编译失败时返回 null 且绝不在已锁 canvas 上请求 2d；preferCanvas2D 正常渲染 2D", () => {
    const glCanvas = document.createElement("canvas");
    const failingGl = createMockWebGL2({ getShaderParameter: vi.fn(() => false) });
    const getCtx = vi.spyOn(glCanvas, "getContext").mockImplementation(((kind: string) =>
      kind === "webgl2" ? (failingGl as unknown as WebGL2RenderingContext) : null) as HTMLCanvasElement["getContext"]);

    expect(createOceanRenderer(glCanvas)).toBeNull();
    expect(failingGl.deleteShader).toHaveBeenCalled();
    expect(getCtx).not.toHaveBeenCalledWith("2d");

    const throwingCanvas = document.createElement("canvas");
    const throwingGl = createMockWebGL2({ createShader: vi.fn(() => { throw new Error("driver crash"); }) });
    const getThrowingCtx = vi.spyOn(throwingCanvas, "getContext").mockImplementation(((kind: string) =>
      kind === "webgl2" ? (throwingGl as unknown as WebGL2RenderingContext) : null) as HTMLCanvasElement["getContext"]);
    expect(createOceanRenderer(throwingCanvas)).toBeNull();
    expect(getThrowingCtx).not.toHaveBeenCalledWith("2d");

    const canvas2d = document.createElement("canvas");
    const ctx2d = { setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), fillStyle: "" };
    vi.spyOn(canvas2d, "getContext").mockImplementation(((kind: string) =>
      kind === "2d" ? (ctx2d as unknown as CanvasRenderingContext2D) : null) as HTMLCanvasElement["getContext"]);

    const r2d = createOceanRenderer(canvas2d, { preferCanvas2D: true })!;
    expect(r2d.isWebGL).toBe(false);
    r2d.setField(makeField(2));
    r2d.resize(800, 600, 2);
    expect(ctx2d.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    r2d.render(makeFrame());
    expect(ctx2d.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
    expect(ctx2d.fillRect).toHaveBeenCalledTimes(2);
    r2d.dispose();

    const emptyCanvas = document.createElement("canvas");
    vi.spyOn(emptyCanvas, "getContext").mockReturnValue(null);
    expect(createOceanRenderer(emptyCanvas)).toBeNull();
  });

  test("WebGL2 生命周期、6-float 顶点布局、webglcontextlost/restored 回调与幂等 dispose", () => {
    const canvas = document.createElement("canvas");
    const gl = createMockWebGL2();
    vi.spyOn(canvas, "getContext").mockImplementation(((k: string) => (k === "webgl2" ? (gl as unknown as WebGL2RenderingContext) : null)) as HTMLCanvasElement["getContext"]);
    const onLost = vi.fn(), onRestored = vi.fn();

    const renderer = createOceanRenderer(canvas, { onContextLost: onLost, onContextRestored: onRestored })!;
    expect(renderer.isWebGL).toBe(true);
    expect(gl.vertexAttribPointer).toHaveBeenCalledWith(0, 2, gl.FLOAT, false, 24, 0);
    expect(gl.vertexAttribPointer).toHaveBeenCalledWith(1, 3, gl.FLOAT, false, 24, 8);
    expect(gl.vertexAttribPointer).toHaveBeenCalledWith(2, 1, gl.FLOAT, false, 24, 20);

    const field = makeField(2);
    renderer.resize(800, 600, 2);
    expect([canvas.width, canvas.height]).toEqual([1600, 1200]);
    expect(gl.viewport).toHaveBeenCalledWith(0, 0, 1600, 1200);
    renderer.setField(field);
    expect(gl.bufferData).toHaveBeenCalledWith(gl.ARRAY_BUFFER, field.buffer, gl.STATIC_DRAW);
    renderer.render(makeFrame());
    expect(gl.uniform3fv).toHaveBeenCalledWith({ name: "uGlowColor" }, makeFrame().palette.glow);
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.POINTS, 0, 2);

    gl._setLost(true);
    const lostEv = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lostEv);
    expect(lostEv.defaultPrevented).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);
    gl.drawArrays.mockClear();
    renderer.render(makeFrame());
    expect(gl.drawArrays).not.toHaveBeenCalled();

    gl._setLost(false); gl.bufferData.mockClear(); gl.viewport.mockClear();
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(onRestored).toHaveBeenCalledWith(true);
    expect(gl.bufferData).toHaveBeenCalledWith(gl.ARRAY_BUFFER, field.buffer, gl.STATIC_DRAW);
    expect(gl.viewport).toHaveBeenCalledWith(0, 0, 1600, 1200);
    renderer.render(makeFrame());
    expect(gl.uniform3fv).toHaveBeenCalledWith({ name: "uGlowColor" }, makeFrame().palette.glow);
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.POINTS, 0, 2);

    const removeSpy = vi.spyOn(canvas, "removeEventListener");
    renderer.dispose(); renderer.dispose();
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(gl.deleteVertexArray).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith("webglcontextlost", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("webglcontextrestored", expect.any(Function));
  });
});

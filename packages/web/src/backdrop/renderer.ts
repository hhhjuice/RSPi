import { BACKDROP_CONFIG } from "./config";
import type { ParticleField } from "./particle-field";
import { lonLatToScreen, type ViewportFit } from "./projection";
import { FRAGMENT_SHADER, VERTEX_SHADER } from "./shaders";
import type { SubsolarPoint } from "./solar";

export interface BackdropPalette {
  land: [number, number, number];
  ocean: [number, number, number];
  primary: [number, number, number];
  ripple: [number, number, number];
  isDark: boolean;
}

export interface RenderFrameState {
  timeSec: number;
  driftDeg: number;
  breath: number;
  subsolar: SubsolarPoint;
  ripples: Float32Array;
  footprints: Float32Array;
  footprintCount: number;
  fit: ViewportFit;
  dpr: number;
  palette: BackdropPalette;
}

/** 将 hex/rgb CSS 颜色字符串解析为 0..1 RGB 三元组。 */
export function parseCssColor(input: string, fallback: [number, number, number]): [number, number, number] {
  const s = input.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0] + hex[0], 16) / 255;
      const g = Number.parseInt(hex[1] + hex[1], 16) / 255;
      const b = Number.parseInt(hex[2] + hex[2], 16) / 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    } else if (hex.length >= 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
      const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
      const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    }
  }
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
  if (match) {
    return [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255];
  }
  return fallback;
}

/** 从当前文档根元素 CSS 变量读取粒子调色板。 */
export function readPaletteFromDocument(isDark: boolean): BackdropPalette {
  const fallbackLand: [number, number, number] = isDark ? [0.8, 0.9, 0.94] : [0.18, 0.24, 0.31];
  const fallbackOcean: [number, number, number] = isDark ? [0.14, 0.28, 0.37] : [0.55, 0.62, 0.68];
  const fallbackPrimary: [number, number, number] = isDark ? [0.37, 0.83, 0.88] : [0.055, 0.486, 0.604];
  const ripple: [number, number, number] = isDark ? [0.68, 0.94, 0.98] : [0.055, 0.486, 0.604];

  if (typeof window === "undefined" || typeof document === "undefined") {
    return { land: fallbackLand, ocean: fallbackOcean, primary: fallbackPrimary, ripple, isDark };
  }
  const style = window.getComputedStyle(document.documentElement);
  return {
    land: parseCssColor(style.getPropertyValue("--particle-land"), fallbackLand),
    ocean: parseCssColor(style.getPropertyValue("--particle-ocean"), fallbackOcean),
    primary: parseCssColor(style.getPropertyValue("--primary"), fallbackPrimary),
    ripple,
    isDark,
  };
}

export interface OceanRenderer {
  readonly isWebGL: boolean;
  setField(field: ParticleField): void;
  resize(width: number, height: number, dpr: number): void;
  render(frame: RenderFrameState): void;
  restore?(): boolean;
  dispose(): void;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function resolveUniforms(gl: WebGL2RenderingContext, program: WebGLProgram) {
  return {
    viewport: gl.getUniformLocation(program, "uViewport"),
    dpr: gl.getUniformLocation(program, "uDpr"),
    scale: gl.getUniformLocation(program, "uScale"),
    yCenter: gl.getUniformLocation(program, "uYCenter"),
    driftDeg: gl.getUniformLocation(program, "uDriftDeg"),
    time: gl.getUniformLocation(program, "uTime"),
    breath: gl.getUniformLocation(program, "uBreath"),
    subsolar: gl.getUniformLocation(program, "uSubsolar"),
    ripples: gl.getUniformLocation(program, "uRipples"),
    footprints: gl.getUniformLocation(program, "uFootprints"),
    footprintCount: gl.getUniformLocation(program, "uFootprintCount"),
    landColor: gl.getUniformLocation(program, "uLandColor"),
    oceanColor: gl.getUniformLocation(program, "uOceanColor"),
    primaryColor: gl.getUniformLocation(program, "uPrimaryColor"),
    rippleColor: gl.getUniformLocation(program, "uRippleColor"),
    isDark: gl.getUniformLocation(program, "uIsDark"),
  };
}

function createWebGLRenderer(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext): OceanRenderer | null {
  let program: WebGLProgram | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let vbo: WebGLBuffer | null = null;
  let u: ReturnType<typeof resolveUniforms> | null = null;
  let particleCount = 0;
  let lastField: ParticleField | null = null;
  let lastSize: { width: number; height: number; dpr: number } | null = null;
  let contextLost = gl.isContextLost();
  let disposed = false;

  const initResources = (): boolean => {
    if (disposed || gl.isContextLost()) return false;
    const nextProgram = createProgram(gl);
    if (!nextProgram) return false;
    const nextVao = gl.createVertexArray();
    const nextVbo = gl.createBuffer();
    if (!nextVao || !nextVbo) {
      if (nextVao) gl.deleteVertexArray(nextVao);
      if (nextVbo) gl.deleteBuffer(nextVbo);
      gl.deleteProgram(nextProgram);
      return false;
    }

    gl.bindVertexArray(nextVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, nextVbo);
    const stride = 4 * Float32Array.BYTES_PER_ELEMENT;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, stride, 2 * Float32Array.BYTES_PER_ELEMENT);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 3 * Float32Array.BYTES_PER_ELEMENT);
    gl.bindVertexArray(null);

    program = nextProgram;
    vao = nextVao;
    vbo = nextVbo;
    u = resolveUniforms(gl, nextProgram);
    if (lastField) {
      gl.bindBuffer(gl.ARRAY_BUFFER, nextVbo);
      gl.bufferData(gl.ARRAY_BUFFER, lastField.buffer, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
    if (lastSize) {
      const targetW = Math.max(1, Math.round(lastSize.width * lastSize.dpr));
      const targetH = Math.max(1, Math.round(lastSize.height * lastSize.dpr));
      gl.viewport(0, 0, targetW, targetH);
    }
    return true;
  };

  if (!initResources()) return null;

  const restore = (): boolean => {
    if (disposed || gl.isContextLost()) return false;
    if (!contextLost && program && vao && vbo) return true;
    contextLost = false;
    if (!initResources()) {
      contextLost = true;
      return false;
    }
    return true;
  };

  const onContextLost = (event: Event) => {
    event.preventDefault();
    contextLost = true;
    program = null;
    vao = null;
    vbo = null;
    u = null;
  };

  const onContextRestored = () => {
    restore();
  };

  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);

  return {
    isWebGL: true,

    setField(field) {
      lastField = field;
      particleCount = field.count;
      if (disposed || contextLost || gl.isContextLost() || !vbo) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, field.buffer, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    },

    resize(width, height, dpr) {
      lastSize = { width, height, dpr };
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;
      if (disposed || contextLost || gl.isContextLost()) return;
      gl.viewport(0, 0, targetW, targetH);
    },

    render(frame) {
      if (disposed || contextLost || gl.isContextLost() || particleCount <= 0 || !program || !vao || !u) return;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

      gl.useProgram(program);
      gl.bindVertexArray(vao);

      gl.uniform2f(u.viewport, frame.fit.width, frame.fit.height);
      gl.uniform1f(u.dpr, frame.dpr);
      gl.uniform1f(u.scale, frame.fit.scale);
      gl.uniform1f(u.yCenter, frame.fit.yCenter);
      gl.uniform1f(u.driftDeg, frame.driftDeg);
      gl.uniform1f(u.time, frame.timeSec);
      gl.uniform1f(u.breath, frame.breath);
      gl.uniform2f(u.subsolar, frame.subsolar.lonDeg, frame.subsolar.latDeg);
      gl.uniform4fv(u.ripples, frame.ripples);
      gl.uniform4fv(u.footprints, frame.footprints);
      gl.uniform1i(u.footprintCount, frame.footprintCount);

      gl.uniform3fv(u.landColor, frame.palette.land);
      gl.uniform3fv(u.oceanColor, frame.palette.ocean);
      gl.uniform3fv(u.primaryColor, frame.palette.primary);
      gl.uniform3fv(u.rippleColor, frame.palette.ripple);
      gl.uniform1f(u.isDark, frame.palette.isDark ? 1 : 0);

      gl.drawArrays(gl.POINTS, 0, particleCount);
      gl.bindVertexArray(null);
    },

    restore,

    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      if (!gl.isContextLost()) {
        if (vbo) gl.deleteBuffer(vbo);
        if (vao) gl.deleteVertexArray(vao);
        if (program) gl.deleteProgram(program);
      }
      vbo = null;
      vao = null;
      program = null;
      u = null;
    },
  };
}

function rgbToCss(rgb: [number, number, number], alpha: number): string {
  return `rgba(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)}, ${alpha.toFixed(3)})`;
}

/** WebGL2 不可用时的 Canvas2D 静态单帧回退。 */
function createCanvas2DFallback(canvas: HTMLCanvasElement): OceanRenderer | null {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    return null;
  }
  if (!ctx) return null;

  let currentField: ParticleField | null = null;

  return {
    isWebGL: false,

    setField(field) {
      currentField = field;
    },

    resize(width, height, dpr) {
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW) canvas.width = targetW;
      if (canvas.height !== targetH) canvas.height = targetH;
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    },

    render(frame) {
      if (!ctx || !currentField) return;
      ctx.clearRect(0, 0, frame.fit.width, frame.fit.height);

      const { buffer, count } = currentField;
      const landStyle = rgbToCss(frame.palette.land, frame.palette.isDark ? 0.72 : 0.56);
      const oceanStyle = rgbToCss(frame.palette.ocean, 0.3);
      const primaryStyle = rgbToCss(frame.palette.primary, 0.9);
      const minHalf = BACKDROP_CONFIG.footprintMinHalfDeg;

      for (let i = 0; i < count; i++) {
        const base = i * 4;
        const lon = buffer[base];
        const lat = buffer[base + 1];
        const kind = buffer[base + 2];
        const [sx, sy] = lonLatToScreen(lon, lat, frame.fit, frame.driftDeg);
        if (sx < -4 || sx > frame.fit.width + 4 || sy < -4 || sy > frame.fit.height + 4) continue;

        let highlighted = false;
        for (let f = 0; f < frame.footprintCount; f++) {
          const fb = f * 4;
          const cLon = 0.5 * (frame.footprints[fb] + frame.footprints[fb + 2]);
          const cLat = 0.5 * (frame.footprints[fb + 1] + frame.footprints[fb + 3]);
          const hLon = Math.max(minHalf, 0.5 * Math.abs(frame.footprints[fb + 2] - frame.footprints[fb]));
          const hLat = Math.max(minHalf, 0.5 * Math.abs(frame.footprints[fb + 3] - frame.footprints[fb + 1]));
          if (Math.abs(lon - cLon) <= hLon && Math.abs(lat - cLat) <= hLat) {
            highlighted = true;
            break;
          }
        }

        const size = highlighted ? 3 : kind > 0.5 ? 2.2 : 1.5;
        ctx.fillStyle = highlighted ? primaryStyle : kind > 0.5 ? landStyle : oceanStyle;
        ctx.fillRect(sx - size * 0.5, sy - size * 0.5, size, size);
      }
    },

    dispose() {
      currentField = null;
    },
  };
}

/** 创建背景渲染器：优先 WebGL2，不可用时自动降级到 Canvas2D 静态渲染。 */
export function createOceanRenderer(
  canvas: HTMLCanvasElement,
  options?: { preferCanvas2D?: boolean },
): OceanRenderer | null {
  if (!options?.preferCanvas2D) {
    try {
      const gl = canvas.getContext("webgl2", {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: "low-power",
        premultipliedAlpha: false,
      });
      if (gl) {
        const renderer = createWebGLRenderer(canvas, gl);
        if (renderer) return renderer;
      }
    } catch {
      // 忽略 WebGL 初始化异常，回退 Canvas2D
    }
  }
  return createCanvas2DFallback(canvas);
}

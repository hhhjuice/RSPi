import { PARTICLE_STRIDE, type ParticleField } from "./particle-field";
import { DEG2RAD, wrapLonDeg, type ViewportFit } from "./projection";
import { FRAGMENT_SHADER, VERTEX_SHADER } from "./shaders";
import { lonLatToUnitSphere, type SubsolarPoint } from "./solar";

type RGB = [number, number, number];
export interface BackdropPalette { land: RGB; ocean: RGB; glow: RGB; isDark: boolean; }
export interface RenderFrameState {
  pointer?: { x: number; y: number; strength: number; time: number };
  driftDeg: number; subsolar: SubsolarPoint; fit: ViewportFit; dpr: number; palette: BackdropPalette;
}
export interface OceanRenderer {
  readonly isWebGL: boolean;
  setField(field: ParticleField): void;
  resize(width: number, height: number, dpr: number): void;
  render(frame: RenderFrameState): void;
  restore?(): boolean;
  dispose(): void;
}
export interface CreateOceanRendererOptions { preferCanvas2D?: boolean; onContextLost?: () => void; onContextRestored?: (restored: boolean) => void; }

export function parseCssColor(input: string, fallback: RGB): RGB {
  const s = input.trim();
  if (s.startsWith("#")) {
    const h = s.slice(1);
    const parts = h.length === 3 ? [h[0] + h[0], h[1] + h[1], h[2] + h[2]] : h.length >= 6 ? [h.slice(0, 2), h.slice(2, 4), h.slice(4, 6)] : null;
    if (parts) { const rgb = parts.map((p) => Number.parseInt(p, 16) / 255) as [number, number, number]; if (rgb.every(Number.isFinite)) return rgb; }
  }
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
  return m ? [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255] : fallback;
}

export function readPaletteFromDocument(isDark: boolean): BackdropPalette {
  const style = typeof document === "undefined" ? null : window.getComputedStyle(document.documentElement);
  const read = (key: string, fallback: RGB) => parseCssColor(style?.getPropertyValue("--particle-" + key) ?? "", fallback);
  return {
    land: read("land", isDark ? [0.8, 0.9, 0.94] : [0.25, 0.26, 0.29]),
    ocean: read("ocean", isDark ? [0.14, 0.28, 0.37] : [0.62, 0.64, 0.67]),
    glow: read("glow", [0.22, 0.74, 0.97]),
    isDark,
  };
}

export function blendPalette(from: BackdropPalette, to: BackdropPalette, progress: number): BackdropPalette {
  const t = progress * progress * (3 - 2 * progress);
  const mix = (a: RGB, b: RGB) => a.map((c, i) => c + (b[i] - c) * t) as RGB;
  return { land: mix(from.land, to.land), ocean: mix(from.ocean, to.ocean), glow: mix(from.glow, to.glow), isDark: to.isDark };
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return sh;
    gl.deleteShader(sh); return null;
  };
  const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER), fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER), prog = vs && fs ? gl.createProgram() : null;
  if (!vs || !fs || !prog) { vs && gl.deleteShader(vs); fs && gl.deleteShader(fs); return null; }
  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (gl.getProgramParameter(prog, gl.LINK_STATUS)) return prog;
  gl.deleteProgram(prog); return null;
}

function createWebGLRenderer(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, opt?: CreateOceanRendererOptions): OceanRenderer | null {
  let program: WebGLProgram | null = null, vao: WebGLVertexArrayObject | null = null, vbo: WebGLBuffer | null = null;
  let u: Record<string, WebGLUniformLocation | null> | null = null;
  let count = 0, lastField: ParticleField | null = null, lastSize: { w: number; h: number; dpr: number } | null = null;
  let lost = gl.isContextLost(), disposed = false;

  const init = (): boolean => {
    if (disposed || gl.isContextLost()) return false;
    const p = createProgram(gl), a = p ? gl.createVertexArray() : null, b = a ? gl.createBuffer() : null;
    if (!p || !a || !b) { a && gl.deleteVertexArray(a); b && gl.deleteBuffer(b); p && gl.deleteProgram(p); return false; }
    gl.bindVertexArray(a); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    const stride = PARTICLE_STRIDE * 4;
    for (const [loc, size, off] of [[0, 2, 0], [1, 3, 8], [2, 1, 20]] as const) {
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off);
    }
    gl.bindVertexArray(null);
    program = p; vao = a; vbo = b;
    u = Object.fromEntries(["uViewport", "uPointer", "uWave", "uDpr", "uScale", "uYCenter", "uDriftDeg", "uSubsolarVec", "uLandColor", "uOceanColor", "uGlowColor", "uIsDark"].map((k) => [k, gl.getUniformLocation(p, k)]));
    if (lastField) { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, lastField.buffer, gl.STATIC_DRAW); gl.bindBuffer(gl.ARRAY_BUFFER, null); }
    if (lastSize) gl.viewport(0, 0, Math.max(1, Math.round(lastSize.w * lastSize.dpr)), Math.max(1, Math.round(lastSize.h * lastSize.dpr)));
    return true;
  };
  if (!init()) return null;

  const restore = () => !disposed && !gl.isContextLost() && ((!lost && Boolean(program && vao && vbo)) || ((lost = false), init() || !(lost = true)));
  const onLost = (e: Event) => { e.preventDefault(); lost = true; program = vao = vbo = u = null; opt?.onContextLost?.(); };
  const onRestored = () => { opt?.onContextRestored?.(restore()); };
  canvas.addEventListener("webglcontextlost", onLost); canvas.addEventListener("webglcontextrestored", onRestored);

  return {
    isWebGL: true,
    setField(f) {
      lastField = f; count = f.count;
      if (!disposed && !lost && !gl.isContextLost() && vbo) { gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, f.buffer, gl.STATIC_DRAW); gl.bindBuffer(gl.ARRAY_BUFFER, null); }
    },
    resize(w, h, dpr) {
      lastSize = { w, h, dpr };
      const tw = Math.max(1, Math.round(w * dpr)), th = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== tw) canvas.width = tw;
      if (canvas.height !== th) canvas.height = th;
      if (!disposed && !lost && !gl.isContextLost()) gl.viewport(0, 0, tw, th);
    },
    render(f) {
      if (disposed || lost || gl.isContextLost() || count <= 0 || !program || !vao || !u) return;
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(program); gl.bindVertexArray(vao);
      gl.uniform2f(u.uPointer, f.pointer?.x ?? 0, f.pointer?.y ?? 0);
      gl.uniform2f(u.uWave, f.pointer?.strength ?? 0, f.pointer?.time ?? 0);
      gl.uniform2f(u.uViewport, f.fit.width, f.fit.height); gl.uniform1f(u.uDpr, f.dpr);
      gl.uniform1f(u.uScale, f.fit.scale); gl.uniform1f(u.uYCenter, f.fit.yCenter); gl.uniform1f(u.uDriftDeg, f.driftDeg);
      gl.uniform3fv(u.uSubsolarVec, lonLatToUnitSphere(f.subsolar.lonDeg, f.subsolar.latDeg));
      gl.uniform3fv(u.uLandColor, f.palette.land); gl.uniform3fv(u.uOceanColor, f.palette.ocean);
      gl.uniform3fv(u.uGlowColor, f.palette.glow); gl.uniform1f(u.uIsDark, f.palette.isDark ? 1 : 0);
      gl.drawArrays(gl.POINTS, 0, count); gl.bindVertexArray(null);
    },
    restore,
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener("webglcontextlost", onLost); canvas.removeEventListener("webglcontextrestored", onRestored);
      if (!gl.isContextLost()) { vbo && gl.deleteBuffer(vbo); vao && gl.deleteVertexArray(vao); program && gl.deleteProgram(program); }
      vbo = vao = program = u = null;
    },
  };
}

const rgbCss = (rgb: [number, number, number], a: number) => `rgba(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)}, ${a.toFixed(3)})`;

function createCanvas2DFallback(canvas: HTMLCanvasElement): OceanRenderer | null {
  let ctx: CanvasRenderingContext2D | null = null;
  try { ctx = canvas.getContext("2d"); } catch { return null; }
  if (!ctx) return null;
  let field: ParticleField | null = null;
  return {
    isWebGL: false,
    setField(f) { field = f; },
    resize(w, h, dpr) {
      const tw = Math.max(1, Math.round(w * dpr)), th = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== tw) canvas.width = tw;
      if (canvas.height !== th) canvas.height = th;
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    render(f) {
      if (!ctx || !field) return;
      ctx.clearRect(0, 0, f.fit.width, f.fit.height);
      const { buffer, count } = field, halfW = f.fit.width * 0.5, halfH = f.fit.height * 0.5;
      for (const isLand of [false, true]) {
        ctx.fillStyle = isLand ? rgbCss(f.palette.land, f.palette.isDark ? 0.72 : 0.56) : rgbCss(f.palette.ocean, 0.3);
        const size = isLand ? 2.2 : 1.5, half = size * 0.5;
        for (let i = 0; i < count; i++) {
          const b = i * PARTICLE_STRIDE;
          if ((buffer[b + 5] > 0.5) !== isLand) continue;
          const sx = halfW + wrapLonDeg(buffer[b] + f.driftDeg) * DEG2RAD * f.fit.scale, sy = halfH - (buffer[b + 1] - f.fit.yCenter) * f.fit.scale;
          if (sx >= -4 && sx <= f.fit.width + 4 && sy >= -4 && sy <= f.fit.height + 4) ctx.fillRect(sx - half, sy - half, size, size);
        }
      }
    },
    dispose() { field = null; },
  };
}

export function createOceanRenderer(canvas: HTMLCanvasElement, opt?: CreateOceanRendererOptions): OceanRenderer | null {
  if (!opt?.preferCanvas2D) {
    let gl: WebGL2RenderingContext | null = null;
    try { gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power", premultipliedAlpha: false }); } catch { gl = null; }
    if (gl) {
      try { return createWebGLRenderer(canvas, gl, opt); } catch { return null; }
    }
  }
  return createCanvas2DFallback(canvas);
}

import type { FeatureCollection, Geometry, MultiPolygon, Polygon, Position } from "geojson";
import { reprojectBox, type ViewMetadata } from "./index.js";
import { getConverter, normalizeEpsg } from "../crs/index.js";

export type Style = { color?: string; opacity?: number; fill?: boolean };
export interface RgbaCanvas { width: number; height: number; data: Uint8Array }

function painter(img: RgbaCanvas, style: Style) {
  const hex = /^#[0-9a-f]{6}$/i.test(style.color ?? "") ? style.color! : "#ff5e40";
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16), op = style.opacity ?? 0.85, { width, height, data } = img;
  return (x: number, y: number, strength = 1) => {
    const ix = Math.floor(x), iy = Math.floor(y); if (ix < 0 || iy < 0 || ix >= width || iy >= height) return;
    const p = (iy * width + ix) << 2, a = op * strength, pr = (data[p + 3] / 255) * (1 - a), al = a + pr; if (!al) return;
    const inv = 1 / al;
    data[p] = Math.round((r * a + data[p] * pr) * inv); data[p + 1] = Math.round((g * a + data[p + 1] * pr) * inv);
    data[p + 2] = Math.round((b * a + data[p + 2] * pr) * inv); data[p + 3] = Math.round(al * 255);
  };
}

function scanRings(rings: readonly (readonly (readonly number[])[])[], width: number, height: number, onSpan: (row: number, c0: number, c1: number) => void) {
  let minY = height, maxY = 0; for (const r of rings) for (const p of r) { if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1]; }
  const r0 = Math.max(0, Math.ceil(minY - 0.5)), r1 = Math.min(height, Math.ceil(maxY - 0.5)); if (r0 >= r1) return;
  const buckets: number[][] = Array.from({ length: r1 - r0 }, () => []);
  for (const ring of rings) for (let i = 1; i < ring.length; i++) {
    const [x0, y0] = ring[i - 1], [x1, y1] = ring[i], first = Math.max(r0, Math.ceil(Math.min(y0, y1) - 0.5)), last = Math.min(r1, Math.ceil(Math.max(y0, y1) - 0.5));
    if (first >= last) continue;
    for (let row = first, slope = (x1 - x0) / (y1 - y0); row < last; row++) buckets[row - r0].push(x0 + (row + 0.5 - y0) * slope);
  }
  for (let k = 0; k < buckets.length; k++) {
    const xs = buckets[k]; if (xs.length < 2) continue; xs.sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i += 2) { const c0 = Math.max(0, Math.ceil(xs[i - 1] - 0.5)), c1 = Math.min(width, Math.ceil(xs[i] - 0.5)); if (c0 < c1) onSpan(r0 + k, c0, c1); }
  }
}

export function rasterizePolygons(polygons: readonly (Polygon | MultiPolygon)[], view: ViewMetadata, pixelSpace: boolean, onSpan: (row: number, c0: number, c1: number) => void) {
  const { width, height, bbox, pixelWindow: [px, py, pw, ph] } = view;
  const mapPt = ([x, y]: Position) => pixelSpace ? [((x - px) * width) / pw, ((y - py) * height) / ph] : [((x - bbox[0]) * width) / (bbox[2] - bbox[0]), ((bbox[3] - y) * height) / (bbox[3] - bbox[1])];
  for (const g of polygons) for (const rings of g.type === "Polygon" ? [g.coordinates] : g.coordinates) scanRings(rings.map((r) => r.map(mapPt)), width, height, onSpan);
}

export function drawVector(img: RgbaCanvas, data: FeatureCollection, view: ViewMetadata, crs: string | null, style: Style) {
  if (!view.crs && crs) throw Error("地理矢量无法叠加到无 CRS 的影像");
  const dot = painter(img, style), { bbox, width, height, pixelWindow: [px, py, pw, ph] } = view;
  const conv = crs && view.crs && normalizeEpsg(crs) !== normalizeEpsg(view.crs) ? getConverter(crs, view.crs) : null;
  let clip: readonly [number, number, number, number] | undefined;
  if (conv && crs && view.crs) try { const b = reprojectBox(view.bbox, view.crs, crs), dx = (b[2] - b[0]) * 0.25 + 1e-6, dy = (b[3] - b[1]) * 0.25 + 1e-6; clip = [b[0] - dx, b[1] - dy, b[2] + dx, b[3] + dy]; } catch { /* safe fallback */ }
  const convert = (p: Position): number[] | null => {
    if (!crs) return [((p[0] - px) * width) / pw, ((p[1] - py) * height) / ph];
    let x = p[0], y = p[1];
    if (conv) { try { [x, y] = conv.forward([x, y]); } catch { return null; } if (!Number.isFinite(x) || !Number.isFinite(y)) return null; }
    return [((x - bbox[0]) * width) / (bbox[2] - bbox[0]), ((bbox[3] - y) * height) / (bbox[3] - bbox[1])];
  };
  const inClip = (pts: Position[]) => { if (!clip) return true; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return x1 >= clip[0] && x0 <= clip[2] && y1 >= clip[1] && y0 <= clip[3]; };
  const line = (pts: (number[] | null)[]) => {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i]; if (!a || !b) continue;
      const [x, y] = a, dx = b[0] - x, dy = b[1] - y; let lo = 0, hi = 1;
      for (const [p, q] of [[-dx, x], [dx, width - x], [-dy, y], [dy, height - y]]) { if (!p && q < 0) { hi = -1; break; } if (p < 0) lo = Math.max(lo, q / p); if (p > 0) hi = Math.min(hi, q / p); }
      if (lo > hi) continue;
      for (let j = 0, n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) * (hi - lo))); j <= n; j++) { const t = lo + ((hi - lo) * j) / n; dot(x + t * dx, y + t * dy); }
    }
  };
  const cleanRing = (r: (number[] | null)[]): number[][] | null => {
    const pts = r.filter((p): p is number[] => p !== null);
    if (pts.length < 3) return null;
    const first = pts[0], last = pts[pts.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) pts.push(first);
    return pts.length >= 4 ? pts : null;
  };
  const shape = (g: Geometry) => {
    if (g.type === "GeometryCollection") g.geometries.forEach(shape);
    else if (g.type === "Point" || g.type === "MultiPoint") for (const c of g.type === "Point" ? [g.coordinates] : g.coordinates) { const p = inClip([c]) ? convert(c) : null; if (p) for (let i = -2; i <= 2; i++) { dot(p[0] + i, p[1]); dot(p[0], p[1] + i); } }
    else if (g.type === "LineString" || g.type === "MultiLineString") for (const ls of g.type === "LineString" ? [g.coordinates] : g.coordinates) { if (inClip(ls)) line(ls.map(convert)); }
    else for (const rings of g.type === "Polygon" ? [g.coordinates] : g.coordinates) {
      if (!rings.some(inClip)) continue;
      const tr = rings.map((r) => r.map(convert));
      if (style.fill) { const filled = tr.map(cleanRing); if (filled[0]) scanRings(filled.filter((r): r is number[][] => r !== null), width, height, (row, c0, c1) => { for (let x = c0; x < c1; x++) dot(x, row, 0.4); }); }
      tr.forEach(line);
    }
  };
  for (const f of data.features) if (f.geometry) shape(f.geometry);
}

export function drawMask(image: RgbaCanvas, mask: RgbaCanvas, base: ViewMetadata, overlay: ViewMetadata, style: Style) {
  if (!!base.crs !== !!overlay.crs) throw Error("掩膜与原图坐标框架不兼容");
  const paint = painter(image, style), { width: W, height: H } = image, { width: MW, height: MH, data: md } = mask;
  const conv = base.crs && overlay.crs && normalizeEpsg(base.crs) !== normalizeEpsg(overlay.crs) ? getConverter(base.crs, overlay.crs) : null;
  const invMx = MW / (overlay.bbox[2] - overlay.bbox[0]), invMy = MH / (overlay.bbox[3] - overlay.bbox[1]), STEP = !conv ? Math.max(W, H) : W >= 32 && H >= 32 ? 16 : 1;
  const toMask = (px: number, py: number): [number, number] | null => {
    let x = base.bbox[0] + (px * (base.bbox[2] - base.bbox[0])) / W;
    let y = base.crs ? base.bbox[3] - (py * (base.bbox[3] - base.bbox[1])) / H : base.bbox[1] + (py * (base.bbox[3] - base.bbox[1])) / H;
    if (conv) { try { [x, y] = conv.forward([x, y]); } catch { return null; } if (!Number.isFinite(x) || !Number.isFinite(y)) return null; }
    const mx = (x - overlay.bbox[0]) * invMx, my = (overlay.crs ? overlay.bbox[3] - y : y - overlay.bbox[1]) * invMy;
    return Number.isFinite(mx) && Number.isFinite(my) ? [mx, my] : null;
  };
  const put = (col: number, row: number, mx: number, my: number) => {
    const ix = Math.floor(mx), iy = Math.floor(my);
    if (ix >= 0 && iy >= 0 && ix < MW && iy < MH) { const p = (iy * MW + ix) << 2; if (md[p + 3] && md[p]) paint(col, row); }
  };
  const gw = Math.ceil(W / STEP) + 1, gh = Math.ceil(H / STEP) + 1, gx = new Float64Array(gw * gh), gy = new Float64Array(gw * gh);
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const m = toMask(Math.min(W, i * STEP), Math.min(H, j * STEP));
    gx[j * gw + i] = m ? m[0] : NaN; gy[j * gw + i] = m ? m[1] : NaN;
  }
  for (let bj = 0; bj < gh - 1; bj++) for (let bi = 0; bi < gw - 1; bi++) {
    const r0 = bj * STEP, c0 = bi * STEP, rh = Math.min(STEP, H - r0), cw = Math.min(STEP, W - c0), k = bj * gw + bi;
    const x00 = gx[k], x10 = gx[k + 1], x01 = gx[k + gw], x11 = gx[k + gw + 1];
    const y00 = gy[k], y10 = gy[k + 1], y01 = gy[k + gw], y11 = gy[k + gw + 1];
    if (Number.isFinite(x00) && Number.isFinite(x10) && Number.isFinite(x01) && Number.isFinite(x11) && Number.isFinite(y00) && Number.isFinite(y10) && Number.isFinite(y01) && Number.isFinite(y11)) {
      for (let dy = 0; dy < rh; dy++) {
        const ty = (dy + 0.5) / rh, lx = x00 + (x01 - x00) * ty, rx = x10 + (x11 - x10) * ty, ly = y00 + (y01 - y00) * ty, ry = y10 + (y11 - y10) * ty;
        for (let dx = 0; dx < cw; dx++) { const tx = (dx + 0.5) / cw; put(c0 + dx, r0 + dy, lx + (rx - lx) * tx, ly + (ry - ly) * tx); }
      }
    } else {
      for (let dy = 0; dy < rh; dy++) for (let dx = 0; dx < cw; dx++) {
        const m = toMask(c0 + dx + 0.5, r0 + dy + 0.5);
        if (m) put(c0 + dx, r0 + dy, m[0], m[1]);
      }
    }
  }
}

const DIGITS = [0x7b6f, 0x2cb7, 0x73e7, 0x73cf, 0x5bc9, 0x79cf, 0x79ef, 0x7249, 0x7bef, 0x7bcf];
export function drawGrid(image: RgbaCanvas, view: ViewMetadata) {
  const paint = painter(image, { color: "#ffffff", opacity: 0.7 }), shadow = painter(image, { color: "#161c22", opacity: 0.8 });
  const label = (val: number, x: number, y: number) => { const t = String(Math.round(val)); if (x + t.length * 4 <= image.width && y + 6 <= image.height) for (let idx = 0; idx < t.length; idx++) for (let i = 0; i < 15; i++) if ((DIGITS[t.charCodeAt(idx) - 48] >> (14 - i)) & 1) { const lx = x + idx * 4 + (i % 3), ty = y + Math.floor(i / 3); shadow(lx + 1, ty + 1); paint(lx, ty); } };
  for (let k = 1; k < 4; k++) {
    const x = Math.floor((image.width * k) / 4), y = Math.floor((image.height * k) / 4);
    for (let r = 0; r < image.height; r++) if (r % 8 < 4) paint(x, r);
    for (let c = 0; c < image.width; c++) if (c % 8 < 4) paint(c, y);
    if (image.width >= 96 && image.height >= 64) { label(view.pixelWindow[0] + (view.pixelWindow[2] * k) / 4, x + 2, 2); label(view.pixelWindow[1] + (view.pixelWindow[3] * k) / 4, 2, y + 2); }
  }
}

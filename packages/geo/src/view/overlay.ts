import { PNG } from "pngjs";
import type { FeatureCollection, Geometry, Position } from "geojson";
import type { ViewMetadata } from "./index.js";
import { bboxTransform } from "../crs/index.js";

export type Style = { color?: string; opacity?: number; fill?: boolean };
export function toView(view: ViewMetadata, coordinate: Position, from: string | null): number[] {
  const { bbox, width, height, crs } = view;
  if (!crs && from) throw Error("地理矢量无法叠加到无 CRS 的影像");
  if (!from) {
    const [x, y, w, h] = view.pixelWindow;
    return [((coordinate[0] - x) * width) / w, ((coordinate[1] - y) * height) / h];
  }
  const [x, y] = from === crs ? coordinate : bboxTransform(from, crs!)(coordinate);
  return [((x - bbox[0]) * width) / (bbox[2] - bbox[0]), ((bbox[3] - y) * height) / (bbox[3] - bbox[1])];
}

function painter(png: PNG, style: Style) {
  const color = /^#[0-9a-f]{6}$/i.test(style.color ?? "") ? style.color! : "#ff5e40";
  const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  const opacity = style.opacity ?? 0.85;
  return (x: number, y: number, strength = 1) => {
    x = Math.floor(x);
    y = Math.floor(y);
    if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
    const pos = (y * png.width + x) * 4;
    const a = opacity * strength,
      prior = (png.data[pos + 3] / 255) * (1 - a),
      alpha = a + prior;
    if (alpha === 0) return;
    rgb.forEach((v, k) => {
      png.data[pos + k] = Math.round((v * a + png.data[pos + k] * prior) / alpha);
    });
    png.data[pos + 3] = Math.round(alpha * 255);
  };
}

export function drawVector(
  png: PNG,
  data: FeatureCollection,
  view: ViewMetadata,
  crs: string | null,
  style: Style,
) {
  const dot = painter(png, style);
  const project = crs && crs !== view.crs && view.crs ? bboxTransform(crs, view.crs) : undefined;
  const convert = (p: Position) => toView(view, project ? project(p) : p, project ? view.crs : crs);
  function line(points: number[][]) {
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1],
        dx = points[i][0] - x,
        dy = points[i][1] - y;
      let lo = 0,
        hi = 1;
      for (const [p, q] of [
        [-dx, x],
        [dx, png.width - x],
        [-dy, y],
        [dy, png.height - y],
      ]) {
        if (!p && q < 0) {
          hi = -1;
          break;
        }
        if (p < 0) lo = Math.max(lo, q / p);
        if (p > 0) hi = Math.min(hi, q / p);
      }
      if (lo > hi) continue;
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) * (hi - lo)));
      for (let j = 0; j <= n; j++) {
        const t = lo + ((hi - lo) * j) / n;
        dot(x + t * dx, y + t * dy);
      }
    }
  }
  function poly(rings: Position[][]) {
    const transformed = rings.map((r) => r.map(convert));
    if (style.fill) {
      const scans = new Map<number, number[]>();
      for (const ring of transformed)
        for (let i = 1; i < ring.length; i++) {
          const [x, y] = ring[i - 1],
            [xx, yy] = ring[i];
          const first = Math.max(0, Math.ceil(Math.min(y, yy) - 0.5)),
            last = Math.min(png.height, Math.ceil(Math.max(y, yy) - 0.5));
          for (let row = first; row < last; row++) {
            if (!scans.has(row)) scans.set(row, []);
            scans.get(row)!.push(x + ((row + 0.5 - y) * (xx - x)) / (yy - y));
          }
        }
      for (const [y, xs] of scans) {
        xs.sort((a, b) => a - b);
        for (let i = 1; i < xs.length; i += 2)
          for (let x = Math.max(0, Math.ceil(xs[i - 1] - 0.5)); x < Math.min(png.width, xs[i] - 0.5); x++)
            dot(x, y, 0.4);
      }
    }
    transformed.forEach(line);
  }
  function shape(g: Geometry) {
    switch (g.type) {
      case "GeometryCollection":
        g.geometries.forEach(shape);
        break;
      case "Point": {
        const [x, y] = convert(g.coordinates);
        for (let i = -2; i <= 2; i++) {
          dot(x + i, y);
          dot(x, y + i);
        }
        break;
      }
      case "MultiPoint":
        g.coordinates.forEach((coordinates) => shape({ type: "Point", coordinates }));
        break;
      case "LineString":
        line(g.coordinates.map(convert));
        break;
      case "MultiLineString":
        g.coordinates.forEach((p) => line(p.map(convert)));
        break;
      case "Polygon":
        poly(g.coordinates);
        break;
      case "MultiPolygon":
        g.coordinates.forEach(poly);
        break;
    }
  }
  for (const f of data.features) if (f.geometry) shape(f.geometry);
}

export function drawMask(image: PNG, mask: PNG, base: ViewMetadata, overlay: ViewMetadata, style: Style) {
  const paint = painter(image, style);
  if (!!base.crs !== !!overlay.crs) throw Error("掩膜与原图坐标框架不兼容");
  const project =
    base.crs && overlay.crs && base.crs !== overlay.crs ? bboxTransform(base.crs, overlay.crs) : undefined;
  for (let row = 0; row < image.height; row++)
    for (let col = 0; col < image.width; col++) {
      let x = base.bbox[0] + ((col + 0.5) * (base.bbox[2] - base.bbox[0])) / image.width;
      let y = base.crs
        ? base.bbox[3] - ((row + 0.5) * (base.bbox[3] - base.bbox[1])) / image.height
        : base.bbox[1] + ((row + 0.5) * (base.bbox[3] - base.bbox[1])) / image.height;
      if (project) [x, y] = project([x, y]);
      const mx = Math.floor((mask.width * (x - overlay.bbox[0])) / (overlay.bbox[2] - overlay.bbox[0]));
      const my = Math.floor(
        (mask.height * (overlay.crs ? overlay.bbox[3] - y : y - overlay.bbox[1])) /
          (overlay.bbox[3] - overlay.bbox[1]),
      );
      if (mx < 0 || my < 0 || mx >= mask.width || my >= mask.height) continue;
      const pos = (my * mask.width + mx) * 4;
      if (mask.data[pos + 3] && mask.data[pos]) paint(col, row);
    }
}

const gridDigits = [
  "111101101101111",
  "010110010010111",
  "111001111100111",
  "111001111001111",
  "101101111001001",
  "111100111001111",
  "111100111101111",
  "111001001001001",
  "111101111101111",
  "111101111001111",
];

export function drawGrid(image: PNG, view: ViewMetadata) {
  const paint = painter(image, { color: "#ffffff", opacity: 0.7 });
  const shadow = painter(image, { color: "#161c22", opacity: 0.8 });
  function label(value: number, x: number, y: number) {
    const text = String(Math.round(value));
    if (x + text.length * 4 > image.width || y + 6 > image.height) return;
    for (const [index, char] of [...text].entries())
      for (let i = 0; i < 15; i++) {
        if (gridDigits[Number(char)]?.[i] !== "1") continue;
        const left = x + index * 4 + (i % 3),
          top = y + Math.floor(i / 3);
        shadow(left + 1, top + 1);
        paint(left, top);
      }
  }
  for (let k = 1; k < 4; k++) {
    const x = Math.floor((image.width * k) / 4),
      y = Math.floor((image.height * k) / 4);
    for (let r = 0; r < image.height; r++) if (r % 8 < 4) paint(x, r);
    for (let c = 0; c < image.width; c++) if (c % 8 < 4) paint(c, y);
    if (image.width >= 96 && image.height >= 64) {
      label(view.pixelWindow[0] + (view.pixelWindow[2] * k) / 4, x + 2, 2);
      label(view.pixelWindow[1] + (view.pixelWindow[3] * k) / 4, 2, y + 2);
    }
  }
}

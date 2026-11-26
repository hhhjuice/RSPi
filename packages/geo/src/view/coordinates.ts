import type { GeoTIFFImage } from "geotiff";
import type { Box, ViewMetadata, ViewOptions } from "./index.js";
import { bboxTransform } from "../crs/index.js";

function readTransform(image: GeoTIFFImage) {
  const keys = image.getGeoKeys();
  const model = keys?.GTModelTypeGeoKey;
  if (model !== undefined && model !== 1 && model !== 2) return;
  const projected = keys?.ProjectedCSTypeGeoKey;
  const code = projected ?? keys?.GeographicTypeGeoKey;
  if (!Number.isInteger(code) || code <= 0 || code >= 32767 || (model === 1 && !projected)) return;
  const tags = image.getFileDirectory();
  const matrix = tags.getValue("ModelTransformation");
  const scale = tags.getValue("ModelPixelScale");
  const tie = tags.getValue("ModelTiepoint");
  let x: number;
  let y: number;
  let dx: number;
  let dy: number;
  if (matrix) {
    if (matrix[1] || matrix[4] || matrix[12] || matrix[13] || matrix[15] !== 1) {
      throw new Error("旋转或倾斜影像需要先校正为北向上栅格");
    }
    dx = matrix[0];
    dy = matrix[5];
    x = matrix[3];
    y = matrix[7];
  } else if (scale && tie?.length === 6) {
    dx = scale[0];
    dy = -scale[1];
    x = tie[3] - tie[0] * dx;
    y = tie[4] - tie[1] * dy;
  } else return;
  if (![x, y, dx, dy].every(Number.isFinite) || dx <= 0 || dy >= 0) throw new Error("需要有效的北向上像元变换");
  if (keys?.GTRasterTypeGeoKey === 2) {
    x -= dx / 2;
    y -= dy / 2;
  }
  return { x, y, dx, dy, crs: `EPSG:${code}`, frame: projected ? "projected" as const : "geographic" as const };
}

export function reprojectBox(box: Box, source: string, target: string): Box {
  if (source === target) return box;
  const transform = bboxTransform(source, target);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= 16; i++) {
    const x = box[0] + (box[2] - box[0]) * i / 16;
    const y = box[1] + (box[3] - box[1]) * i / 16;
    for (const p of [[x, box[1]], [x, box[3]], [box[0], y], [box[2], y]]) {
      const [tx, ty] = transform(p);
      xs.push(tx);
      ys.push(ty);
    }
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function viewExtent(image: GeoTIFFImage, options: ViewOptions): ViewMetadata {
  const maxSize = options.maxSize ?? 1024;
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 2048) throw new Error("size 必须是 1 到 2048 之间的整数");
  const geo = readTransform(image);
  let bounds: Box = [0, 0, image.getWidth(), image.getHeight()];
  if (options.mode === "window") {
    const b = options.bbox;
    if (!b || b.length !== 4 || !b.every(Number.isFinite) || b[2] <= b[0] || b[3] <= b[1]) throw new Error("bbox 无效");
    if (options.bboxCrs === "pixel" || (!geo && !options.bboxCrs)) bounds = b;
    else {
      if (!geo) throw new Error("像素影像缺少 CRS，无法转换地理范围");
      const [west, south, east, north] = reprojectBox(b, options.bboxCrs ?? geo.crs, geo.crs);
      bounds = [
        (west - geo.x) / geo.dx, (north - geo.y) / geo.dy,
        (east - geo.x) / geo.dx, (south - geo.y) / geo.dy,
      ];
    }
  }
  const left = Math.max(0, Math.floor(bounds[0]));
  const top = Math.max(0, Math.floor(bounds[1]));
  const right = Math.min(image.getWidth(), Math.ceil(bounds[2]));
  const bottom = Math.min(image.getHeight(), Math.ceil(bounds[3]));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) throw new Error("bbox 与影像没有交集");
  const scale = Math.min(1, maxSize / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
    pixelWindow: [left, top, width, height],
    bbox: geo ? [geo.x + left * geo.dx, geo.y + bottom * geo.dy, geo.x + right * geo.dx, geo.y + top * geo.dy] : [left, top, right, bottom],
    crs: geo?.crs ?? null, frame: geo?.frame ?? "pixel",
  };
}

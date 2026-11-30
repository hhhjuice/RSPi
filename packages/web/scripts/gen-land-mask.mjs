/**
 * 一次性生成脚本：将 world-atlas/land-110m.json 按 Miller 圆柱投影栅格化为 1024×512 陆地二值掩膜，
 * 使用交替行程编码（LEB128 varint）+ Base64 输出到 src/backdrop/land-mask.ts。
 *
 * 运行方式：node packages/web/scripts/gen-land-mask.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { feature } from "topojson-client";

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(__dirname, "..");

const WIDTH = 1024;
const HEIGHT = 512;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MILLER_Y_MAX = 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * (Math.PI / 2)));

function latDegToMillerY(latDeg) {
  const clamped = Math.max(-89.999, Math.min(89.999, latDeg));
  return 1.25 * Math.log(Math.tan(Math.PI / 4 + 0.4 * (clamped * DEG2RAD)));
}

function millerYToLatDeg(y) {
  return 2.5 * (Math.atan(Math.exp(0.8 * y)) - Math.PI / 4) * RAD2DEG;
}

/**
 * 展开跨越 ±180° 反子午线的经度坐标环；若环绕极点（首尾经度差接近 ±360°），沿对应极点补全闭合。
 */
function unwrapRing(ring) {
  if (ring.length === 0) return [];
  const out = [[ring[0][0], ring[0][1]]];
  let offset = 0;
  for (let i = 1; i < ring.length; i++) {
    const prevLon = ring[i - 1][0];
    const currLon = ring[i][0];
    const diff = currLon - prevLon;
    if (diff > 180) offset -= 360;
    else if (diff < -180) offset += 360;
    out.push([currLon + offset, ring[i][1]]);
  }

  const first = out[0];
  const last = out[out.length - 1];
  const wrapDelta = last[0] - first[0];
  if (Math.abs(wrapDelta) > 180) {
    // 绕极点一圈（如南极洲）
    const poleLat = first[1] < 0 ? -90 : 90;
    out.push([last[0], poleLat]);
    out.push([first[0], poleLat]);
    out.push([first[0], first[1]]);
  } else if (last[0] !== first[0] || last[1] !== first[1]) {
    out.push([first[0], first[1]]);
  }
  return out;
}

/**
 * 在 Miller 投影平面内将多边形（含洞）扫描线栅格化到 mask（值为 1 表示陆地）。
 */
function rasterizePolygon(polygonRings, mask) {
  const unwrappedRings = polygonRings.map(unwrapRing).filter((r) => r.length >= 4);
  if (unwrappedRings.length === 0) return;

  // 计算展开后的经度范围，决定需要检查哪些 360° 周期平移
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const projectedRings = unwrappedRings.map((ring) =>
    ring.map(([lon, lat]) => {
      const y = latDegToMillerY(lat);
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      return [lon, y];
    }),
  );

  // 决定需要覆盖 [-180, 180] 的 360° 平移集合
  const shifts = [];
  const startShift = Math.floor((-180 - maxLon) / 360) * 360;
  const endShift = Math.ceil((180 - minLon) / 360) * 360;
  for (let s = startShift; s <= endShift; s += 360) {
    if (maxLon + s >= -180 && minLon + s <= 180) {
      shifts.push(s);
    }
  }

  // row 0 在最北（+MILLER_Y_MAX），row HEIGHT-1 在最南（-MILLER_Y_MAX）
  const rowStart = Math.max(0, Math.floor(((MILLER_Y_MAX - maxY) / (2 * MILLER_Y_MAX)) * HEIGHT));
  const rowEnd = Math.min(
    HEIGHT - 1,
    Math.ceil(((MILLER_Y_MAX - minY) / (2 * MILLER_Y_MAX)) * HEIGHT),
  );

  const crossings = [];
  for (const shift of shifts) {
    for (let row = rowStart; row <= rowEnd; row++) {
      const y = MILLER_Y_MAX - ((row + 0.5) / HEIGHT) * (2 * MILLER_Y_MAX);
      crossings.length = 0;

      for (const ring of projectedRings) {
        for (let i = 0; i < ring.length - 1; i++) {
          const [x1, y1] = ring[i];
          const [x2, y2] = ring[i + 1];
          if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
            const t = (y - y1) / (y2 - y1);
            crossings.push(x1 + t * (x2 - x1) + shift);
          }
        }
      }

      if (crossings.length < 2) continue;
      crossings.sort((a, b) => a - b);

      const rowOffset = row * WIDTH;
      for (let i = 0; i + 1 < crossings.length; i += 2) {
        const lonStart = Math.max(-180, crossings[i]);
        const lonEnd = Math.min(180, crossings[i + 1]);
        if (lonEnd <= -180 || lonStart >= 180) continue;

        const colStart = Math.max(0, Math.ceil(((lonStart + 180) / 360) * WIDTH - 0.5));
        const colEnd = Math.min(WIDTH - 1, Math.floor(((lonEnd + 180) / 360) * WIDTH - 0.5));
        for (let col = colStart; col <= colEnd; col++) {
          mask[rowOffset + col] = 1;
        }
      }
    }
  }
}

function encodeRleLeb128(mask) {
  const bytes = [];
  let expected = 0;
  let i = 0;
  while (i < mask.length) {
    let run = 0;
    while (i < mask.length && mask[i] === expected) {
      run++;
      i++;
    }
    let val = run;
    while (val >= 0x80) {
      bytes.push((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    bytes.push(val);
    expected = expected === 0 ? 1 : 0;
  }
  return Buffer.from(bytes).toString("base64");
}

function main() {
  const worldPath = resolve(webDir, "node_modules/world-atlas/land-110m.json");
  const topology = JSON.parse(readFileSync(worldPath, "utf8"));
  const geo = feature(topology, topology.objects.land);

  const polygons =
    geo.type === "FeatureCollection"
      ? geo.features.flatMap((f) =>
          f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates,
        )
      : geo.geometry.type === "Polygon"
        ? [geo.geometry.coordinates]
        : geo.geometry.coordinates;

  const mask = new Uint8Array(WIDTH * HEIGHT);
  for (const poly of polygons) {
    rasterizePolygon(poly, mask);
  }

  let landCount = 0;
  for (let i = 0; i < mask.length; i++) landCount += mask[i];

  const encoded = encodeRleLeb128(mask);
  const outPath = resolve(webDir, "src/backdrop/land-mask.ts");

  const lines = [];
  for (let i = 0; i < encoded.length; i += 100) {
    lines.push(`  "${encoded.slice(i, i + 100)}",`);
  }

  const tsContent = `/**
 * 世界陆地二值掩膜（Miller 圆柱投影，${WIDTH}×${HEIGHT}）。
 * 由 scripts/gen-land-mask.mjs 基于 Natural Earth 110m（world-atlas）离线生成，运行时零依赖。
 */

export const LAND_MASK_WIDTH = ${WIDTH};
export const LAND_MASK_HEIGHT = ${HEIGHT};

// 交替行程编码（从 0=海洋 开始，LEB128 变长整数）后 Base64 编码
const ENCODED_RLE = [
${lines.join("\n")}
].join("");

let cachedMask: Uint8Array | null = null;

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 解码并返回长度 ${WIDTH * HEIGHT} 的 Uint8Array（1=陆地，0=海洋）。结果带缓存。 */
export function decodeLandMask(): Uint8Array {
  if (cachedMask) return cachedMask;
  const bytes = decodeBase64(ENCODED_RLE);
  const total = LAND_MASK_WIDTH * LAND_MASK_HEIGHT;
  const mask = new Uint8Array(total);
  let pos = 0;
  let idx = 0;
  let value = 0;

  while (idx < bytes.length && pos < total) {
    let run = 0;
    let shift = 0;
    while (idx < bytes.length) {
      const byte = bytes[idx++];
      run |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    if (value === 1 && run > 0) {
      const end = Math.min(total, pos + run);
      mask.fill(1, pos, end);
    }
    pos += run;
    value = value === 0 ? 1 : 0;
  }

  cachedMask = mask;
  return mask;
}
`;

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, tsContent, "utf8");

  // 采样验证与终端 ASCII 预览
  const sample = (lon, lat) => {
    const col = Math.max(0, Math.min(WIDTH - 1, Math.floor(((lon + 180) / 360) * WIDTH)));
    const y = latDegToMillerY(lat);
    const row = Math.max(
      0,
      Math.min(HEIGHT - 1, Math.floor(((MILLER_Y_MAX - y) / (2 * MILLER_Y_MAX)) * HEIGHT)),
    );
    return mask[row * WIDTH + col];
  };

  console.log(
    `Generated ${outPath}: ${WIDTH}x${HEIGHT}, land=${((landCount / mask.length) * 100).toFixed(1)}%, base64=${encoded.length} bytes`,
  );
  console.log("Samples:", {
    "Congo (20E, 0)": sample(20, 0),
    "Pacific (150W, 0)": sample(-150, 0),
    "China (105E, 35N)": sample(105, 35),
    "Caspian Sea (51E, 41N)": sample(51, 41),
    "Australia (135E, 25S)": sample(135, -25),
    "Greenland (40W, 72N)": sample(-40, 72),
    "Antarctica (0, 82S)": sample(0, -82),
    "Chukotka (179W, 66N)": sample(-179, 66),
    "NorthAtlantic (35W, 30N)": sample(-35, 30),
  });

  // 缩略 ASCII 地图确认无破面
  console.log("\nASCII preview (80x24):");
  for (let r = 0; r < 24; r++) {
    const row = Math.floor(((r + 0.5) / 24) * HEIGHT);
    let line = "";
    for (let c = 0; c < 80; c++) {
      const col = Math.floor(((c + 0.5) / 80) * WIDTH);
      line += mask[row * WIDTH + col] ? "#" : ".";
    }
    console.log(line);
  }
}

main();

/**
 * 构建产物守护（防止"源码合规、产物失效"再次发生）：
 * 1. .glass / .glass-strong / .ol-zoom 必须在无条件规则中保留标准 backdrop-filter 模糊
 *    （仅 -webkit- 前缀或 none 会让磨砂材质在现代浏览器中失效）。
 * 2. html / :root 根字号必须保持 100% 或 16px，避免 Tailwind 的 rem 尺寸体系整体缩放。
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STANDARD_BACKDROP_FILTER = /(?<![-\w])backdrop-filter\s*:\s*([^;}]+)/g;
const VALID_BLUR_VALUE = /(?:blur\(|var\(--tw-backdrop-blur\b)/;
const FONT_SIZE_DECL = /(?<![-\w])font-size\s*:\s*([^;}]+)/g;
const ROOT_SUBJECT = /^(?:html(?:\[[^\]]*\])*|:root(?:\[[^\]]*\])*)$/;

function parseRules(css) {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];

  function walk(source, unconditional) {
    let i = 0;
    while (i < source.length) {
      while (i < source.length && /\s/.test(source[i])) i++;
      if (i >= source.length) break;

      const start = i;
      let inString = null;
      while (i < source.length) {
        const ch = source[i];
        if (inString) {
          if (ch === "\\") i++;
          else if (ch === inString) inString = null;
        } else if (ch === '"' || ch === "'") {
          inString = ch;
        } else if (ch === ";" || ch === "{") {
          break;
        }
        i++;
      }
      if (i >= source.length) break;
      if (source[i] === ";") {
        i++;
        continue;
      }

      const prelude = source.slice(start, i).trim();
      i++; // skip '{'
      const bodyStart = i;
      let depth = 1;
      inString = null;
      while (i < source.length && depth > 0) {
        const ch = source[i];
        if (inString) {
          if (ch === "\\") i++;
          else if (ch === inString) inString = null;
        } else if (ch === '"' || ch === "'") {
          inString = ch;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
        }
        i++;
      }

      const body = source.slice(bodyStart, i - 1);
      if (prelude.startsWith("@")) {
        if (/^@(?:layer|media|supports|container|scope)\b/.test(prelude)) {
          walk(body, unconditional && /^@layer\b/.test(prelude));
        }
      } else {
        rules.push({ selector: prelude, body, unconditional });
      }
    }
  }

  walk(cleaned, true);
  return rules;
}

function splitSelectors(selector) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts.filter(Boolean);
}

/** 提取复杂选择器最右侧的目标复合选择器（忽略括号/属性内的组合符）。 */
function subjectSelector(part) {
  let depth = 0;
  let lastCombinator = -1;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[\s>+~]/.test(ch)) lastCombinator = i;
  }
  return part.slice(lastCombinator + 1);
}

function targetsClass(selector, classToken) {
  return splitSelectors(selector).some((part) => subjectSelector(part) === classToken);
}

function targetsRoot(selector) {
  return splitSelectors(selector).some((part) => ROOT_SUBJECT.test(subjectSelector(part)));
}

function hasValidBackdropBlur(body) {
  const matches = [...body.matchAll(STANDARD_BACKDROP_FILTER)];
  if (matches.length === 0) return false;
  const lastValue = matches[matches.length - 1][1].trim();
  return VALID_BLUR_VALUE.test(lastValue);
}

export function verifyCss(css) {
  const rules = parseRules(css);
  const failures = [];

  for (const token of [".glass", ".glass-strong", ".ol-zoom"]) {
    const matched = rules.filter((rule) => rule.unconditional && targetsClass(rule.selector, token));
    if (matched.length === 0) {
      failures.push(`未找到 ${token} 无条件规则`);
      continue;
    }
    if (!matched.some((rule) => hasValidBackdropBlur(rule.body))) {
      failures.push(`${token} 缺少有效的标准 backdrop-filter 模糊声明（仅 -webkit- 前缀或 none 会让磨砂材质失效）`);
    }
  }

  for (const rule of rules) {
    if (!targetsRoot(rule.selector)) continue;
    for (const match of rule.body.matchAll(FONT_SIZE_DECL)) {
      const value = match[1].trim();
      if (!/^(16px|100%)$/.test(value)) {
        failures.push(`根字号（${rule.selector}）为 ${value}，必须保持 100% 或 16px（rem 基准）`);
      }
    }
  }

  return failures;
}

const isCli =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  const assetsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "assets");
  const css = readdirSync(assetsDir)
    .filter((name) => name.endsWith(".css"))
    .map((name) => readFileSync(join(assetsDir, name), "utf8"))
    .join("\n");

  const failures = verifyCss(css);
  if (failures.length > 0) {
    console.error(`构建产物校验失败：\n${failures.map((item) => `  - ${item}`).join("\n")}`);
    process.exit(1);
  }

  console.log("构建产物校验通过：磨砂材质与 rem 基准完好");
}

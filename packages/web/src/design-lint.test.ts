import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = dirname(fileURLToPath(import.meta.url));
const SP = "(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y|h|w|size|min-h|min-w|max-h|max-w|top|left|right|bottom|inset|inset-x|inset-y|translate-x|translate-y|scroll-mt|scroll-pt)";

interface Rule {
  id: string;
  description: string;
  pattern: RegExp;
  accept?: (m: RegExpExecArray, rel: string, lines?: readonly string[], idx?: number) => boolean;
  css?: boolean;
}

const norm = (p: string) => p.replaceAll("\\", "/");
const rules: Rule[] = [
  { id: "icon-library", description: "图标必须使用 Reicon（经 @/components/icons 导出）", pattern: /lucide-react|\breicon-react(?:\/[^"'`\s]*)?/g, accept: (_m, r) => norm(r) !== "components/icons.tsx" },
  { id: "saturated-color", description: "禁止高饱和/多余语义色（仅允许中性色、primary 强调色、低饱和 success 与 destructive）", pattern: /\b(?:amber|emerald|red|green|yellow|orange|rose|teal|cyan|sky|slate|lime|indigo|violet|purple|pink|fuchsia|blue)-\d{2,3}\b/g, css: true },
  { id: "hardcoded-color", description: "禁止在类名中硬编码颜色，请使用设计 token", pattern: /\b(?:bg|text|border|ring|fill|stroke)-\[#[0-9a-fA-F]{3,8}\]/g, css: true },
  { id: "theme-literal", description: "禁止字面黑白类名（bg-white/bg-black/text-white/text-black），请使用主题 token", pattern: /\b(?:bg|text|border)-(?:white|black)(?:\/\d+)?\b/g, css: true },
  { id: "gradient", description: "组件中禁止装饰性渐变（仅允许在 styles/ 与 backdrop/ 中用于材质或背景渲染）", pattern: /gradient|\bbg-(?:linear|radial|conic)(?:-[^\s"'`}]*)?/g, css: true, accept: (_m, r) => !norm(r).startsWith("styles/") && !norm(r).startsWith("backdrop/") },
  { id: "complex-shadow", description: "阴影集中定义在材质和动效样式或使用 shadow-glass / shadow-overlay", pattern: /\bshadow-(?:xs|2xs|sm|md|lg|xl|2xl|card|float|popover|inner|glow|\[)/g, css: true },
  { id: "raw-backdrop-blur", description: "组件中禁止直接使用 backdrop-blur-* 或裸 backdrop-filter，请使用 .glass / .glass-strong 或 GlassPanel", pattern: /\bbackdrop-blur(?:-[\w[\]]+)?\b|backdrop-filter\s*:/g, css: true, accept: (_m, r) => !norm(r).startsWith("styles/") },
  { id: "motion-literal", description: "组件内关键帧与循环动效集中到 styles/，统一处理减少动态效果", pattern: /@keyframes\b|animation\s*:[^;]*\binfinite\b/g, css: true, accept: (_m, r) => !norm(r).startsWith("styles/") },
  { id: "transition-all", description: "禁止使用 transition-all 或 transition: all，必须显式声明过渡属性", pattern: /\btransition-all\b|transition\s*:\s*all\b/g, css: true },
  {
    id: "font-size",
    description: "字号只允许 13 / 14 / 15 / 16 / 18px（含 text-sm / text-base / text-lg）及展示字号 text-display",
    pattern: /\btext-(?:xs|xl|[2-9]xl)\b|\btext-\[(\d+(?:\.\d+)?)px\]|font-size\s*:\s*(\d+(?:\.\d+)?)px/g,
    css: true,
    accept: (m, rel, lines, idx) => {
      const px = m[1] ?? m[2];
      if (px !== undefined && ["13", "14", "15", "16", "18"].includes(px)) return false;
      if (norm(rel) === "styles/globals.css" && px === "12" && lines && idx !== undefined) {
        if (lines.slice(Math.max(0, idx - 10), idx + 1).join("\n").includes(".ol-attribution")) return false;
      }
      return true;
    },
  },
  { id: "spacing-grid", description: "间距与尺寸必须是 4px 的整数倍（禁止 *.5 刻度）", pattern: new RegExp(`(?<![\\w-])-?${SP}-\\d+\\.5(?![\\w.])`, "g"), css: true },
  {
    id: "spacing-arbitrary",
    description: "任意值间距必须是 4px 的整数倍",
    pattern: new RegExp(`(?<![\\w-])-?${SP}-\\[(-?\\d+(?:\\.\\d+)?)(px|rem)\\]`, "g"),
    css: true,
    accept: (m) => { const v = Number(m[1]) * (m[2] === "rem" ? 16 : 1); return Math.abs(v) > 1 && v % 4 !== 0; },
  },
  {
    id: "radius",
    description: "圆角需在 8–40px（rounded-lg 起；圆形 rounded-full 豁免）",
    pattern: /\brounded(?:-[trblse]{1,2})?(?:-(?:xs|sm|md|none))?(?=[\s"'`}]|$)|\brounded(?:-[trblse]{1,2})?-\[(\d+)px\]/g,
    css: true,
    accept: (m) => m[1] === undefined || Number(m[1]) < 8 || Number(m[1]) > 40,
  },
];

function collect(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) collect(p, out);
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== "test-setup.ts") out.push(p);
  }
  return out;
}

function scanText(source: string, rel: string) {
  const isCss = rel.endsWith(".css"), lines = source.split("\n"), out: Array<{ file: string; line: number; rule: string; snippet: string }> = [];
  lines.forEach((text, i) => {
    for (const r of rules) {
      if (isCss && !r.css) continue;
      r.pattern.lastIndex = 0;
      for (let m = r.pattern.exec(text); m; m = r.pattern.exec(text)) {
        if (!r.accept || r.accept(m, rel, lines, i)) out.push({ file: rel, line: i + 1, rule: r.id, snippet: m[0] });
      }
    }
  });
  return out;
}

describe("DESIGN.md 规范守护", () => {
  it("源代码不违反可机器校验的设计约束", () => {
    const violations = collect(srcDir).flatMap((f) => scanText(readFileSync(f, "utf8"), relative(srcDir, f)));
    expect(violations.length, `\n${violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.snippet}`).join("\n")}\n`).toBe(0);
  });

  it("动效样式保留系统降级与关键交互", () => {
    const css = readFileSync(join(srcDir, "styles/motion.css"), "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toMatch(/animation-iteration-count:\s*1 !important/);
    expect(css).toMatch(/transition-duration:\s*1ms !important/);
  });

  it("规则描述完整", () => {
    for (const r of rules) expect(r.description.length).toBeGreaterThan(0);
  });

  it.each([
    [".bad { animation: pulse 2s infinite; }", "chat/demo.css", ["motion-literal"]],
    ['import X from "reicon-react/icons/X";', "components/demo.tsx", ["icon-library"]],
    ['import X from "reicon-react/icons/X";', "components/icons.tsx", []],
    ['<div className="bg-linear-to-r text-blue-500 backdrop-blur-md" />', "chat/card.tsx", ["saturated-color", "gradient", "raw-backdrop-blur"]],
    [".card { font-size: 12px; backdrop-filter: blur(8px); @apply bg-radial; }", "chat/local.css", ["gradient", "raw-backdrop-blur", "font-size"]],
    [".rspi-map-canvas .ol-attribution {\n  font-size: 12px;\n}\n.glass {\n  backdrop-filter: blur(12px);\n}", "styles/globals.css", []],
    [".bad {\n  font-size: 12px;\n}", "styles/globals.css", ["font-size"]],
  ])("校验规则与豁免 %s (%s)", (src, rel, expected) => {
    expect(scanText(src, rel).map((v) => v.rule)).toEqual(expected);
  });
});

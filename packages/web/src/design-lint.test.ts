/**
 * 设计规范守护测试：把 DESIGN.md（眠海设计系统）中可机器校验的约束固化为回归测试。
 * 扫描 src 下所有非测试 .tsx/.ts/.css 源文件，命中任一规则即失败并列出位置。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = dirname(fileURLToPath(import.meta.url));

function collect(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) collect(path, out);
    else if (/\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== "test-setup.ts") {
      out.push(path);
    }
  }
  return out;
}

interface Rule {
  id: string;
  description: string;
  pattern: RegExp;
  /** 返回 false 表示该命中豁免。 */
  accept?: (match: RegExpExecArray, relPath: string) => boolean;
  css?: boolean;
}

const SPACING_PREFIX =
  "(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y|h|w|size|min-h|min-w|max-h|max-w|top|left|right|bottom|inset|inset-x|inset-y|translate-x|translate-y|scroll-mt|scroll-pt)";

const rules: Rule[] = [
  {
    id: "icon-library",
    description: "图标必须使用 Reicon（经 @/components/icons 导出）",
    pattern: /lucide-react/g,
  },
  {
    id: "saturated-color",
    description: "禁止高饱和/多余语义色（仅允许中性色、primary 强调色与 destructive）",
    pattern:
      /\b(?:amber|emerald|red|green|yellow|orange|rose|teal|cyan|sky|slate|lime|indigo|violet|purple|pink|fuchsia)-\d{2,3}\b/g,
  },
  {
    id: "hardcoded-color",
    description: "禁止在类名中硬编码颜色，请使用设计 token",
    pattern: /\b(?:bg|text|border|ring|fill|stroke)-\[#[0-9a-fA-F]{3,8}\]/g,
  },
  {
    id: "theme-literal",
    description: "禁止字面黑白类名（bg-white/bg-black/text-white/text-black），请使用主题 token",
    pattern: /\b(?:bg|text|border)-(?:white|black)(?:\/\d+)?\b/g,
  },
  {
    id: "gradient",
    description: "组件中禁止装饰性渐变（仅允许在 styles/ 与 backdrop/ 中用于材质或背景渲染）",
    pattern: /gradient/g,
    css: true,
    accept: (_match, relPath) => {
      const normalized = relPath.replaceAll("\\", "/");
      return !normalized.startsWith("styles/") && !normalized.startsWith("backdrop/");
    },
  },
  {
    id: "complex-shadow",
    description: "仅允许使用设计令牌阴影（shadow-glass / shadow-overlay / shadow-glow）",
    pattern: /\bshadow-(?:xs|2xs|sm|md|lg|xl|2xl|card|float|popover|inner|\[)/g,
  },
  {
    id: "raw-backdrop-blur",
    description: "组件中禁止直接使用 backdrop-blur-*，请使用 .glass / .glass-strong 或 GlassPanel",
    pattern: /\bbackdrop-blur(?:-[\w[\]]+)?\b/g,
  },
  {
    id: "transition-all",
    description: "禁止使用 transition-all 或 transition: all，必须显式声明过渡属性",
    pattern: /\btransition-all\b|transition\s*:\s*all\b/g,
    css: true,
  },
  {
    id: "font-size",
    description: "字号只允许 14 / 16 / 18px（text-sm / text-base / text-lg）及展示字号 text-display",
    pattern: /\btext-(?:xs|xl|[2-9]xl)\b|\btext-\[(\d+(?:\.\d+)?)px\]/g,
    accept: (m) => m[1] === undefined || !["14", "16", "18"].includes(m[1]),
  },
  {
    id: "spacing-grid",
    description: "间距与尺寸必须是 4px 的整数倍（禁止 *.5 刻度）",
    pattern: new RegExp(`(?<![\\w-])-?${SPACING_PREFIX}-\\d+\\.5(?![\\w.])`, "g"),
  },
  {
    id: "spacing-arbitrary",
    description: "任意值间距必须是 4px 的整数倍",
    pattern: new RegExp(`(?<![\\w-])-?${SPACING_PREFIX}-\\[(-?\\d+(?:\\.\\d+)?)(px|rem)\\]`, "g"),
    accept: (m) => {
      const value = Number(m[1]) * (m[2] === "rem" ? 16 : 1);
      // 1px 细线与 0 值豁免
      if (Math.abs(value) <= 1) return false;
      return value % 4 !== 0;
    },
  },
  {
    id: "radius",
    description: "圆角需在 8–40px（rounded-lg 起；圆形 rounded-full 豁免）",
    pattern:
      /\brounded(?:-[trblse]{1,2})?(?:-(?:xs|sm|md|none))?(?=[\s"'`}]|$)|\brounded(?:-[trblse]{1,2})?-\[(\d+)px\]/g,
    accept: (m) => {
      if (m[1] === undefined) return true;
      const value = Number(m[1]);
      return value < 8 || value > 40;
    },
  },
];

interface Violation {
  file: string;
  line: number;
  rule: string;
  snippet: string;
}

function scan(): Violation[] {
  const violations: Violation[] = [];
  for (const file of collect(srcDir)) {
    const isCss = file.endsWith(".css");
    const relPath = relative(srcDir, file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((text, index) => {
      for (const rule of rules) {
        if (isCss && !rule.css) continue;
        rule.pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = rule.pattern.exec(text))) {
          if (rule.accept && !rule.accept(match, relPath)) continue;
          violations.push({
            file: relPath,
            line: index + 1,
            rule: rule.id,
            snippet: match[0],
          });
        }
      }
    });
  }
  return violations;
}

describe("DESIGN.md 规范守护", () => {
  it("源代码不违反可机器校验的设计约束", () => {
    const violations = scan();
    const report = violations
      .map((v) => `${v.file}:${v.line} [${v.rule}] ${v.snippet}`)
      .join("\n");
    expect(violations.length, `\n${report}\n`).toBe(0);
  });

  it("规则描述完整", () => {
    for (const rule of rules) expect(rule.description.length).toBeGreaterThan(0);
  });
});
